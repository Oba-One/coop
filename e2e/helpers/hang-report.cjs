const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const answerTimeoutMs = 4000;

function openSocket(url) {
  const Socket =
    globalThis.WebSocket ??
    require(require.resolve('ws', { paths: [path.resolve(__dirname, '../../packages/api')] }));
  return new Promise((resolve, reject) => {
    const socket = new Socket(url);
    socket.addEventListener('open', () => resolve(socket));
    socket.addEventListener('error', () => reject(new Error('could not attach')));
  });
}

async function attach(url) {
  const socket = await openSocket(url);
  const events = [];
  const waiting = new Map();
  let nextId = 0;
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id) {
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    } else {
      events.push(message);
    }
  });
  return {
    events,
    close: () => socket.close(),
    // Resolves to null when the target does not answer in time.
    send(method, params = {}, timeoutMs = answerTimeoutMs) {
      nextId += 1;
      const id = nextId;
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          resolve(message.result ?? { error: message.error });
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

/** Runs inside an extension context: times every storage area and database table it can read. */
async function probeStorage() {
  const timed = async (read) => {
    const startedAt = performance.now();
    const outcome = await Promise.race([
      read().then(
        () => 'ok',
        (error) => `error: ${error?.message ?? error}`,
      ),
      new Promise((resolve) => setTimeout(() => resolve('STUCK'), 2000)),
    ]);
    return `${outcome} ${Math.round(performance.now() - startedAt)}ms`;
  };
  const report = {};
  if (globalThis.chrome?.storage) {
    report['chrome.storage.local'] = await timed(() => chrome.storage.local.get(null));
    report['chrome.storage.sync'] = await timed(() => chrome.storage.sync.get(null));
  }
  for (const { name } of (await indexedDB.databases?.()) ?? []) {
    let database;
    report[`open ${name}`] = await timed(
      () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => {
            database = request.result;
            resolve();
          };
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error('blocked'));
        }),
    );
    if (!database) continue;
    const slow = [];
    const sizes = {};
    await Promise.all(
      [...database.objectStoreNames].map(async (store) => {
        const outcome = await timed(
          () =>
            new Promise((resolve, reject) => {
              const request = database.transaction(store).objectStore(store).count();
              request.onsuccess = () => {
                if (request.result > 0) sizes[store] = request.result;
                resolve();
              };
              request.onerror = () => reject(request.error);
            }),
        );
        if (!outcome.startsWith('ok')) slow.push(`${store}: ${outcome}`);
      }),
    );
    report[`tables of ${name}`] = slow.length ? slow.join('; ') : 'all readable';
    report[`rows in ${name}`] = sizes;
    database.close();
  }
  report.downloads = performance
    .getEntriesByType('resource')
    .filter((entry) => /huggingface|hf\.co|githubusercontent|jsdelivr|thirdweb/.test(entry.name))
    .map(
      (entry) =>
        `${entry.name.slice(0, 110)} ${entry.responseEnd ? `done ${Math.round(entry.duration)}ms` : 'running'}`,
    );
  return report;
}

/** Records what a thread spends its time on and lists the busiest functions. */
async function profile(session, milliseconds) {
  await session.send('Profiler.enable');
  await session.send('Profiler.start');
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
  const stopped = await session.send('Profiler.stop', {}, 15_000);
  const nodes = stopped?.profile?.nodes;
  if (!nodes) return '  profile: none';
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const parents = new Map();
  for (const node of nodes) for (const child of node.children ?? []) parents.set(child, node.id);
  const hits = new Map();
  for (const id of stopped.profile.samples ?? []) hits.set(id, (hits.get(id) ?? 0) + 1);
  const total = stopped.profile.samples?.length || 1;
  const name = (node) =>
    `${node.callFrame.functionName || '(anon)'}@${node.callFrame.url.split('/').pop()}:${node.callFrame.lineNumber + 1}:${node.callFrame.columnNumber + 1}`;
  const self = new Map();
  const inclusive = new Map();
  for (const [id, count] of hits) {
    const seen = new Set();
    for (let at = id; at !== undefined; at = parents.get(at)) {
      const label = name(byId.get(at));
      if (at === id) self.set(label, (self.get(label) ?? 0) + count);
      if (!seen.has(label)) inclusive.set(label, (inclusive.get(label) ?? 0) + count);
      seen.add(label);
    }
  }
  const top = (map, size) =>
    [...map]
      .sort((left, right) => right[1] - left[1])
      .slice(0, size)
      .map(([label, count]) => `${Math.round((100 * count) / total)}% ${label}`)
      .join(' | ');
  return `  busiest itself: ${top(self, 10)}\n  busiest with callees: ${top(inclusive, 25)}`;
}

/** Counts messages this context receives, by type, for a few seconds. */
function countMessages() {
  return new Promise((resolve) => {
    const counts = {};
    const listener = (message) => {
      const type = message?.type ?? 'unknown';
      counts[type] = (counts[type] ?? 0) + 1;
    };
    chrome.runtime.onMessage.addListener(listener);
    setTimeout(() => {
      chrome.runtime.onMessage.removeListener(listener);
      resolve(counts);
    }, 3000);
  });
}

async function describeTarget(target) {
  const lines = [`- ${target.type} ${target.url.replace(/^chrome-extension:\/\/[^/]+/, '')}`];
  let session;
  try {
    session = await attach(target.webSocketDebuggerUrl);
  } catch (error) {
    return [...lines, `  ${error.message}`];
  }
  const startedAt = Date.now();
  // Wait for a timer, not just a value: the debugger can answer in the middle of a busy loop.
  const alive = await session.send('Runtime.evaluate', {
    expression: 'new Promise((resolve) => setTimeout(() => resolve(1), 0))',
    awaitPromise: true,
  });
  if (alive) {
    lines.push(`  thread: answers in ${Date.now() - startedAt}ms`);
    if (/background\.js|sidepanel|offscreen/.test(target.url)) {
      const counted = session.send(
        'Runtime.evaluate',
        { expression: `(${countMessages})()`, awaitPromise: true, returnByValue: true },
        8000,
      );
      lines.push(await profile(session, 3000));
      lines.push(`  messages received in 3s: ${JSON.stringify((await counted)?.result?.value)}`);
    }
    const probe = await session.send(
      'Runtime.evaluate',
      { expression: `(${probeStorage})()`, awaitPromise: true, returnByValue: true },
      20_000,
    );
    lines.push(`  storage: ${JSON.stringify(probe?.result?.value ?? probe ?? 'no answer')}`);
    await session.send('Runtime.enable');
    const logs = session.events
      .filter((event) => /consoleAPICalled|exceptionThrown/.test(event.method))
      .map((event) =>
        (event.params.args ?? [event.params.exceptionDetails?.exception ?? {}])
          .map((arg) => arg.value ?? arg.description ?? '')
          .join(' ')
          .slice(0, 260),
      );
    lines.push(...logs.slice(-12).map((log) => `  log: ${log}`));
  } else {
    lines.push('  thread: BLOCKED');
    void session.send('Debugger.enable');
    void session.send('Debugger.pause');
    const deadline = Date.now() + 8000;
    let paused;
    while (!paused && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      paused = session.events.find((event) => event.method === 'Debugger.paused');
    }
    const frames = paused?.params.callFrames ?? [];
    lines.push(
      frames.length
        ? `  running: ${frames
            .slice(0, 25)
            .map((frame) => `${frame.functionName || '(anonymous)'} ${frame.url.split('/').pop()}`)
            .join(' < ')}`
        : '  running: could not be interrupted',
    );
    void session.send('Debugger.resume');
  }
  session.close();
  return lines;
}

/** Prints what every part of the extension is doing. Used when it stops answering in a test. */
async function reportHang(userDataDir, reason) {
  const lines = [`HANG REPORT: ${reason}`];
  try {
    lines.push(
      execSync(
        'free -m; uptime; ps -eo pcpu,rss,etimes,args --sort=-pcpu | head -8 | cut -c1-230',
      ).toString(),
    );
    const [port] = fs
      .readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8')
      .split('\n');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    for (const target of targets) {
      lines.push(...(await describeTarget(target)));
    }
  } catch (error) {
    lines.push(`report failed: ${error.stack ?? error}`);
  }
  console.log(`${lines.join('\n')}\nEND HANG REPORT`);
}

module.exports = { reportHang };

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InferenceWorkerRequest, InferenceWorkerResponse } from '../../inference-worker';
import { AgentTransformersBridge } from '../transformers-bridge';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: InferenceWorkerResponse }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  posted: InferenceWorkerRequest[] = [];
  terminate = vi.fn();

  constructor(readonly url: string) {
    FakeWorker.instances.push(this);
  }

  postMessage(message: InferenceWorkerRequest) {
    this.posted.push(message);
  }

  reply(message: InferenceWorkerResponse) {
    this.onmessage?.({ data: message });
  }

  get generations() {
    return this.posted.filter((message) => message.type === 'refine');
  }
}

async function loadedBridge() {
  const bridge = new AgentTransformersBridge();
  const loading = bridge.load();
  const worker = FakeWorker.instances[0];
  worker.reply({ type: 'status', status: 'ready' });
  await loading;
  return { bridge, worker };
}

describe('AgentTransformersBridge', () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads the model in the inference worker and shares one load between callers', async () => {
    const bridge = new AgentTransformersBridge();
    const loads = Promise.all([bridge.load(), bridge.load()]);

    expect(FakeWorker.instances).toHaveLength(1);
    const [worker] = FakeWorker.instances;
    expect(worker.url).toContain('inference-worker.js');
    expect(worker.posted).toEqual([{ type: 'init', device: 'wasm' }]);
    expect(bridge.ready).toBe(false);
    expect(bridge.initializing).toBe(true);

    worker.reply({ type: 'status', status: 'ready' });
    await loads;

    expect(bridge.ready).toBe(true);
    expect(bridge.initializing).toBe(false);
  });

  it('matches each result to the generation that asked for it', async () => {
    const { bridge, worker } = await loadedBridge();
    const first = bridge.generate('first prompt', { maxTokens: 10 });
    const second = bridge.generate('second prompt', { maxTokens: 20 });
    await vi.waitFor(() => expect(worker.generations).toHaveLength(2));
    const [firstRequest, secondRequest] = worker.generations;

    expect(firstRequest).toMatchObject({
      prompt: 'first prompt',
      maxTokens: 10,
      sampling: { temperature: 0.2, doSample: false },
    });
    worker.reply({ type: 'refine-result', id: secondRequest.id, output: 'second', durationMs: 1 });
    worker.reply({ type: 'refine-result', id: firstRequest.id, output: 'first', durationMs: 1 });

    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
  });

  it('ends the worker and rejects running generations on teardown, then can load again', async () => {
    const { bridge, worker } = await loadedBridge();
    const generation = bridge.generate('slow prompt', { maxTokens: 512 });
    await vi.waitFor(() => expect(worker.generations).toHaveLength(1));

    bridge.teardown();

    await expect(generation).rejects.toThrow('Local model was stopped.');
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(bridge.ready).toBe(false);

    void bridge.load().catch(() => {});
    expect(FakeWorker.instances).toHaveLength(2);
  });

  it('reports a failed load and retries with a new worker', async () => {
    const bridge = new AgentTransformersBridge();
    const loading = bridge.load();
    FakeWorker.instances[0].reply({
      type: 'status',
      status: 'failed',
      error: 'Could not download the model.',
    });

    await expect(loading).rejects.toThrow('Could not download the model.');
    expect(bridge.initializing).toBe(false);

    void bridge.load().catch(() => {});
    expect(FakeWorker.instances).toHaveLength(2);
  });

  it('can be tried again when the browser refuses to start a worker', async () => {
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new Error('Workers are unavailable.');
        }
      },
    );
    const bridge = new AgentTransformersBridge();

    await expect(bridge.load()).rejects.toThrow('Workers are unavailable.');

    vi.stubGlobal('Worker', FakeWorker);
    const retry = bridge.load();
    FakeWorker.instances[0].reply({ type: 'status', status: 'ready' });
    await expect(retry).resolves.toBeUndefined();
  });
});

import { WebsocketProvider } from 'y-websocket';
import type * as Y from 'yjs';

/** A connection that lasts this long counts as working. */
const stableConnectionMs = 10_000;
const defaultMaxBackoffMs = 2_500;
const unstableMaxBackoffMs = 30_000;

/**
 * Connects a Yjs document to the sync server.
 *
 * y-websocket resets its reconnect delay as soon as a connection opens. When the server accepts a
 * connection and then drops it, for example because the document is over its size limit, that means
 * about ten reconnects a second without end. This keeps the delay growing until a connection holds.
 */
export function connectWebsocketSync(
  url: string,
  roomId: string,
  doc: Y.Doc,
  params?: Record<string, string>,
) {
  const provider = new WebsocketProvider(url, roomId, doc, {
    connect: true,
    params,
    maxBackoffTime: defaultMaxBackoffMs,
  });
  let connectedAt: number | undefined;
  let droppedInARow = 0;

  provider.on('status', ({ status }) => {
    if (status === 'connected') connectedAt = Date.now();
  });
  // Emitted just before y-websocket works out its next reconnect delay.
  provider.on('connection-close', () => {
    if (connectedAt === undefined) {
      // It never opened, so this is an ordinary outage. Recover quickly when the network returns.
      provider.maxBackoffTime = defaultMaxBackoffMs;
      return;
    }
    droppedInARow = Date.now() - connectedAt < stableConnectionMs ? droppedInARow + 1 : 0;
    connectedAt = undefined;
    provider.wsUnsuccessfulReconnects = droppedInARow;
    provider.maxBackoffTime = droppedInARow > 0 ? unstableMaxBackoffMs : defaultMaxBackoffMs;
  });

  return provider;
}

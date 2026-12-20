import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { connectWebsocketSync } from '../websocket';

/** A server connection that opens, then closes after `openForMs`. Never closes when undefined. */
class FakeSocket {
  static openForMs: number | undefined;
  static refuse = false;
  static opened: FakeSocket[] = [];
  readonly OPEN = 1;
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;

  constructor() {
    FakeSocket.opened.push(this);
    setTimeout(() => {
      if (FakeSocket.refuse) {
        this.drop();
        return;
      }
      this.readyState = 1;
      this.onopen?.();
      if (FakeSocket.openForMs !== undefined) {
        setTimeout(() => this.drop(), FakeSocket.openForMs);
      }
    }, 1);
  }

  send() {}

  close() {
    this.readyState = 3;
  }

  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
}

describe('connectWebsocketSync', () => {
  let provider: ReturnType<typeof connectWebsocketSync>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.opened = [];
    FakeSocket.refuse = false;
  });

  afterEach(() => {
    provider.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('slows down when the server keeps accepting and then dropping the connection', async () => {
    FakeSocket.openForMs = 5;
    provider = connectWebsocketSync('ws://sync.test/yws', 'room', new Y.Doc());

    await vi.advanceTimersByTimeAsync(60_000);
    const inFirstMinute = FakeSocket.opened.length;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(inFirstMinute).toBeLessThanOrEqual(12);
    expect(FakeSocket.opened.length - inFirstMinute).toBeLessThanOrEqual(3);
  });

  it('reconnects quickly after a connection that had been working', async () => {
    FakeSocket.openForMs = undefined;
    provider = connectWebsocketSync('ws://sync.test/yws', 'room', new Y.Doc());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.opened).toHaveLength(1);

    FakeSocket.opened[0].drop();
    await vi.advanceTimersByTimeAsync(200);

    expect(FakeSocket.opened).toHaveLength(2);
  });

  it('returns to quick reconnects once a connection holds', async () => {
    FakeSocket.openForMs = 5;
    provider = connectWebsocketSync('ws://sync.test/yws', 'room', new Y.Doc());
    await vi.advanceTimersByTimeAsync(10_000);

    FakeSocket.openForMs = undefined;
    await vi.advanceTimersByTimeAsync(60_000);
    const beforeDrop = FakeSocket.opened.length;
    FakeSocket.opened[beforeDrop - 1].drop();
    await vi.advanceTimersByTimeAsync(200);

    expect(FakeSocket.opened.length).toBe(beforeDrop + 1);
  });

  it('recovers quickly from an outage that follows one short connection', async () => {
    FakeSocket.openForMs = 500;
    provider = connectWebsocketSync('ws://sync.test/yws', 'room', new Y.Doc());
    await vi.advanceTimersByTimeAsync(510);
    FakeSocket.refuse = true;
    await vi.advanceTimersByTimeAsync(120_000);
    const duringOutage = FakeSocket.opened.length;

    FakeSocket.refuse = false;
    await vi.advanceTimersByTimeAsync(3_000);

    expect(FakeSocket.opened.length).toBeGreaterThan(duringOutage);
  });
});

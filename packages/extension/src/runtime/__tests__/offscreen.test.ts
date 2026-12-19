import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runAgentCycle = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../agent/runner', () => ({ runAgentCycle }));
vi.mock('../receiver-sync-offscreen', () => ({}));
vi.mock('../coop-sync-offscreen', () => ({}));

describe('offscreen document', () => {
  let onMessage: (message: { type: string; payload?: unknown }) => void;

  beforeEach(async () => {
    vi.resetModules();
    runAgentCycle.mockClear();
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () => ({ ok: true, data: { pairings: [], coops: [] } })),
        onMessage: {
          addListener: (listener: typeof onMessage) => {
            onMessage = listener;
          },
        },
      },
    });
    await import('../offscreen');
  });

  afterEach(() => vi.unstubAllGlobals());

  it('runs one agent cycle for each run message', async () => {
    onMessage({ type: 'run-agent-cycle-if-pending', payload: { force: true, reason: 'capture' } });

    await vi.waitFor(() => expect(runAgentCycle).toHaveBeenCalled());
    expect(runAgentCycle).toHaveBeenCalledTimes(1);
    expect(runAgentCycle).toHaveBeenCalledWith({ force: true, reason: 'capture' });
  });
});

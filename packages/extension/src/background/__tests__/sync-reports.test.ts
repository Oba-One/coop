import { beforeEach, describe, expect, it, vi } from 'vitest';

const contextMocks = vi.hoisted(() => ({
  reportCoopSyncRuntime: vi.fn(async (patch: object) => patch),
  setRuntimeHealth: vi.fn(async (patch: object) => patch),
}));
const dashboardMocks = vi.hoisted(() => ({
  refreshBadge: vi.fn(async () => undefined),
  refreshIfSyncStatusChanged: vi.fn(async () => undefined),
}));

vi.hoisted(() => {
  const listener = { addListener: () => undefined, removeListener: () => undefined };
  const area = { get: async () => ({}), set: async () => undefined, remove: async () => undefined };
  globalThis.chrome = {
    runtime: { id: 'test', getURL: (path: string) => path, onMessage: listener },
    storage: { local: area, sync: area, session: area, onChanged: listener },
    alarms: { onAlarm: listener },
  } as unknown as typeof chrome;
});

vi.mock('../context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../context')>()),
  ...contextMocks,
}));
vi.mock('../dashboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard')>()),
  ...dashboardMocks,
}));

const { dispatchRegistryMessage } = await import('../handler-registry');
const context = { sender: {} } as Parameters<typeof dispatchRegistryMessage>[1];

describe('sync reports', () => {
  beforeEach(() => vi.clearAllMocks());

  it('saves health, then refreshes only if the visible status changed', async () => {
    await dispatchRegistryMessage(
      { type: 'report-sync-health', payload: { syncError: true, note: 'No signaling.' } },
      context,
    );

    expect(contextMocks.setRuntimeHealth).toHaveBeenCalledWith({
      syncError: true,
      lastSyncError: 'No signaling.',
    });
    expect(dashboardMocks.refreshIfSyncStatusChanged).toHaveBeenCalledTimes(1);
    expect(dashboardMocks.refreshBadge).not.toHaveBeenCalled();
  });

  // Every sidepanel reload reports each coop that is missing its sync secrets. Refreshing on those
  // reports reloads the sidepanel again, without end.
  it('never refreshes for runtime details, even when two coops report different errors', async () => {
    for (const name of ['Forest Coop', 'River Coop']) {
      await dispatchRegistryMessage(
        {
          type: 'report-coop-sync-runtime',
          payload: { mode: 'degraded', lastError: `Sync secrets are unavailable for ${name}.` },
        },
        context,
      );
    }

    expect(contextMocks.reportCoopSyncRuntime).toHaveBeenCalledTimes(2);
    expect(dashboardMocks.refreshIfSyncStatusChanged).not.toHaveBeenCalled();
    expect(dashboardMocks.refreshBadge).not.toHaveBeenCalled();
  });
});

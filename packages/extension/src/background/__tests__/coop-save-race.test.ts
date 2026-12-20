import 'fake-indexeddb/auto';
import {
  type CoopSharedState,
  type GreenGoodsGardenState,
  createInitialGreenGoodsState,
  setAuthSession,
} from '@coop/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAuthSession, makeCoopState } from '../../__tests__/fixtures';

const agentMocks = vi.hoisted(() => ({
  emitAgentObservationIfMissing: vi.fn(async () => undefined),
  ensureOnboardingBurst: vi.fn(async () => undefined),
  requestAgentCycle: vi.fn(async (_reason: string) => undefined as unknown),
}));

vi.hoisted(() => {
  const listener = { addListener: () => undefined, removeListener: () => undefined };
  const area = { get: async () => ({}), set: async () => undefined, remove: async () => undefined };
  globalThis.chrome = {
    runtime: { id: 'test', getURL: (path: string) => path, onMessage: listener, sendMessage() {} },
    storage: { local: area, sync: area, session: area, onChanged: listener },
    alarms: { onAlarm: listener },
  } as unknown as typeof chrome;
});

vi.mock('../dashboard', () => ({ refreshBadge: vi.fn(async () => undefined) }));
vi.mock('../handlers/agent', () => agentMocks);

const { db, getCoops, saveState, updateCoop, updateCoopGreenGoodsState } = await import(
  '../context'
);
const { handleCreateCoop } = await import('../handlers/coop');

function garden(patch: Partial<GreenGoodsGardenState>) {
  return (current: GreenGoodsGardenState | undefined) =>
    ({ ...(current as GreenGoodsGardenState), ...patch }) satisfies GreenGoodsGardenState;
}

async function storedCoop(coopId: string): Promise<CoopSharedState> {
  const coop = (await getCoops()).find((candidate) => candidate.profile.id === coopId);
  if (!coop) throw new Error('Coop was not stored.');
  return coop;
}

describe('saving a coop while something else changes it', () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it('keeps both of two garden updates made at the same time', async () => {
    const base = makeCoopState();
    const coop = {
      ...base,
      greenGoods: createInitialGreenGoodsState({
        coopName: base.profile.name,
        purpose: base.profile.purpose,
        setupInsights: base.setupInsights,
      }),
    } as CoopSharedState;
    await saveState(coop);

    await Promise.all([
      updateCoopGreenGoodsState({
        coopId: coop.profile.id,
        apply: garden({ lastProfileSyncAt: '2026-03-22T00:00:00.000Z' }),
      }),
      updateCoopGreenGoodsState({
        coopId: coop.profile.id,
        apply: garden({ lastDomainSyncAt: '2026-03-22T00:00:01.000Z' }),
      }),
    ]);

    expect((await storedCoop(coop.profile.id)).greenGoods).toMatchObject({
      lastProfileSyncAt: '2026-03-22T00:00:00.000Z',
      lastDomainSyncAt: '2026-03-22T00:00:01.000Z',
    });
  });

  it('asks the sync runtime to pick up an update', async () => {
    const coop = makeCoopState();
    await saveState(coop);
    const sendMessage = vi.spyOn(chrome.runtime, 'sendMessage');

    await updateCoop(coop.profile.id, (current) => current);

    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'refresh-coop-sync-bindings' }),
    );
    sendMessage.mockRestore();
  });

  it('keeps a garden the agent links while the coop is still being created', async () => {
    await setAuthSession(db, {
      ...makeAuthSession(),
      passkey: { id: 'credential-1', rpId: 'coop.test', publicKey: '0xabcdef1234567890' },
    } as Parameters<typeof setAuthSession>[1]);
    agentMocks.requestAgentCycle.mockImplementationOnce(async () => {
      const [created] = await getCoops();
      await updateCoopGreenGoodsState({
        coopId: created.profile.id,
        apply: garden({
          status: 'linked',
          gardenAddress: '0x3333333333333333333333333333333333333333',
        }),
      });
    });

    const result = await handleCreateCoop({
      type: 'create-coop',
      payload: {
        coopName: 'Garden Coop',
        purpose: 'Check that creation keeps the garden.',
        creatorDisplayName: 'Mina',
        captureMode: 'manual',
        seedContribution: 'A seed.',
        greenGoods: { enabled: true },
        creator: {
          id: 'member-creator-1',
          displayName: 'Mina',
          role: 'creator',
          authMode: 'passkey',
          address: '0x1111111111111111111111111111111111111111',
          joinedAt: '2026-03-01T00:00:00.000Z',
          identityWarning: '',
          passkeyCredentialId: 'credential-1',
        },
        setupInsights: makeCoopState().setupInsights,
      },
    } as unknown as Parameters<typeof handleCreateCoop>[0]);

    expect(result.ok).toBe(true);
    expect(agentMocks.requestAgentCycle).toHaveBeenCalledTimes(1);
    const stored = await storedCoop((result.data as CoopSharedState).profile.id);
    expect(stored.greenGoods).toMatchObject({
      status: 'linked',
      gardenAddress: '0x3333333333333333333333333333333333333333',
    });
    expect(stored.memberAccounts[0]).toMatchObject({ status: 'predicted' });
    expect(stored.memberCommitments).toHaveLength(1);
    expect(result.data).toEqual(stored);
  });
});

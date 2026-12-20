import { describe, expect, it } from 'vitest';
import { createCoop } from '../../coop/flows';
import { hydrateCoopDoc, readCoopState } from '../../coop/sync';
import { saveCoopState, updateStoredCoop } from '../db-crud-content';
import { isRedactedSyncRoomSecret } from '../db-crud-sync';
import { CoopDexie } from '../db-schema';

async function setup() {
  const db = new CoopDexie(`test-${crypto.randomUUID()}`);
  const { state: coop } = createCoop({
    coopName: 'Storage Coop',
    purpose: 'Check stored updates.',
    creatorDisplayName: 'Ada',
    captureMode: 'manual',
    seedContribution: 'A seed.',
    setupInsights: {
      summary: 'Notes are scattered today.',
      crossCuttingPainPoints: ['Scattered notes'],
      crossCuttingOpportunities: ['Shared memory'],
      lenses: (
        [
          'capital-formation',
          'impact-reporting',
          'governance-coordination',
          'knowledge-garden-resources',
        ] as const
      ).map((lens) => ({
        lens,
        currentState: 'Manual.',
        painPoints: 'Slow.',
        improvements: 'Shared.',
      })),
    },
  });
  await saveCoopState(db, coop);
  const read = async () =>
    readCoopState(hydrateCoopDoc((await db.coopDocs.get(coop.profile.id))?.encodedState));
  return { db, coop, read };
}

describe('updateStoredCoop', () => {
  it('gives each change the result of the one before it', async () => {
    const { db, coop, read } = await setup();

    await Promise.all(
      ['one', 'two', 'three'].map((commitment) =>
        updateStoredCoop(db, coop.profile.id, (current) => ({
          ...current,
          memberCommitments: [...current.memberCommitments, commitment],
        })),
      ),
    );

    expect((await read()).memberCommitments).toEqual(['one', 'two', 'three']);
  });

  it('leaves the coop as it was when the change throws', async () => {
    const { db, coop, read } = await setup();
    const before = await read();

    await expect(
      updateStoredCoop(db, coop.profile.id, () => {
        throw new Error('not allowed');
      }),
    ).rejects.toThrow('not allowed');

    expect(await read()).toEqual(before);
  });

  it('ignores changes to the sync room, so it cannot store a secret', async () => {
    const { db, coop, read } = await setup();

    await updateStoredCoop(db, coop.profile.id, (current) => ({
      ...current,
      syncRoom: { ...current.syncRoom, roomSecret: 'plain-text-secret' },
    }));

    expect(isRedactedSyncRoomSecret((await read()).syncRoom.roomSecret)).toBe(true);
  });

  it('does nothing for a coop that is not stored', async () => {
    const { db } = await setup();

    await expect(updateStoredCoop(db, 'coop-missing', (current) => current)).resolves.toBe(
      undefined,
    );
    expect(await db.coopDocs.count()).toBe(1);
  });
});

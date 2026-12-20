import { type AuthSession, predictMemberAccountAddress } from '@coop/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeCoopState } from '../../../../__tests__/fixtures';
import { NestMembersSection, type NestMembersSectionProps } from '../NestMembersSection';

vi.mock('../NestEditSections', () => ({
  NestMemoryCharterSection: () => null,
  NestProfileSection: () => null,
  NestRitualSection: () => null,
  NestSetupSection: () => null,
  NestSoulSection: () => null,
}));
vi.mock('../NestInviteSection', () => ({ NestInviteSection: () => null }));
vi.mock('../NestReceiverSection', () => ({ NestReceiverSection: () => null }));

const REAL_ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';

async function renderMembers(input: {
  onchainMode: 'mock' | 'live';
  demo: boolean;
  safeCapability?: 'executed' | 'stubbed' | 'unavailable';
}) {
  const base = makeCoopState();
  const address = input.demo
    ? await predictMemberAccountAddress({
        mode: 'mock',
        authSession: {} as AuthSession,
        coopId: base.profile.id,
        memberId: base.members[0].id,
        chainKey: base.onchainState.chainKey,
      })
    : REAL_ADDRESS;
  const activeCoop = {
    ...base,
    onchainState: {
      ...base.onchainState,
      safeCapability: input.safeCapability ?? base.onchainState.safeCapability,
    },
    memberAccounts: [
      { memberId: base.members[0].id, accountAddress: address, accountType: 'kernel' },
    ],
  } as unknown as NestMembersSectionProps['activeCoop'];

  render(
    <NestMembersSection
      activeCoop={activeCoop}
      orchestration={{} as NestMembersSectionProps['orchestration']}
      runtimeConfig={
        {
          onchainMode: input.onchainMode,
          privacyMode: 'off',
        } as NestMembersSectionProps['runtimeConfig']
      }
      stealthMetaAddress={null}
      inviteControlsOpen={false}
      inviteFocusRequest={0}
      setInviteControlsOpen={vi.fn()}
      advancedControls
    />,
  );
  return screen
    .queryAllByRole('link')
    .find((link) => link.getAttribute('href')?.toLowerCase().includes(address.toLowerCase()));
}

describe('NestMembersSection', () => {
  afterEach(cleanup);

  it.each(['mock', 'live'] as const)(
    'warns about a demo member address in a %s build and does not link it',
    async (onchainMode) => {
      const link = await renderMembers({ onchainMode, demo: true });

      expect(screen.getByText(/demo address, do not send funds/i)).toBeTruthy();
      expect(link).toBeUndefined();
    },
  );

  it.each(['mock', 'live'] as const)(
    'links a real member address in a %s build',
    async (onchainMode) => {
      const link = await renderMembers({ onchainMode, demo: false });

      expect(screen.queryByText(/demo address/i)).toBeNull();
      expect(link).toBeTruthy();
    },
  );

  it.each([
    ['executed', 1],
    ['stubbed', 0],
    ['unavailable', 0],
  ] as const)('links the Safe address only when it is deployed (%s)', async (capability, links) => {
    await renderMembers({ onchainMode: 'mock', demo: true, safeCapability: capability });

    expect(screen.queryAllByRole('link')).toHaveLength(links);
    expect(screen.queryAllByText(/no live safe yet, do not send funds/i)).toHaveLength(1 - links);
  });
});

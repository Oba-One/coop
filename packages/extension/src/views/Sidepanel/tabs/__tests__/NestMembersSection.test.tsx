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

const MEMBER_ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';

function renderMembers(safeCapability: 'stubbed' | 'executed') {
  const base = makeCoopState();
  const activeCoop = {
    ...base,
    onchainState: { ...base.onchainState, safeCapability },
    memberAccounts: [
      { memberId: base.members[0].id, accountAddress: MEMBER_ADDRESS, accountType: 'kernel' },
    ],
  } as unknown as NestMembersSectionProps['activeCoop'];

  render(
    <NestMembersSection
      activeCoop={activeCoop}
      orchestration={{} as NestMembersSectionProps['orchestration']}
      runtimeConfig={
        { onchainMode: 'mock', privacyMode: 'off' } as NestMembersSectionProps['runtimeConfig']
      }
      stealthMetaAddress={null}
      inviteControlsOpen={false}
      inviteFocusRequest={0}
      setInviteControlsOpen={vi.fn()}
      advancedControls
    />,
  );
}

function memberAddressLink() {
  return screen
    .queryAllByRole('link')
    .find((link) => link.getAttribute('href')?.toLowerCase().includes(MEMBER_ADDRESS));
}

describe('NestMembersSection', () => {
  afterEach(cleanup);

  it('warns about a demo member address and does not link it to the explorer', () => {
    renderMembers('stubbed');

    expect(screen.getByText(/demo address, do not send funds/i)).toBeTruthy();
    expect(memberAddressLink()).toBeUndefined();
  });

  it('links a real member address in a coop with a live Safe', () => {
    renderMembers('executed');

    expect(screen.queryByText(/demo address/i)).toBeNull();
    expect(memberAddressLink()).toBeTruthy();
  });
});

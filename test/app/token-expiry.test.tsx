import { describe, expect, it } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { githubConnectionChanged, TokenExpiryBanner, tokenExpiryWarning } from '../../app/components/TokenExpiryBanner';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

describe('GitHub key expiry warning', () => {
  it('warns from 14 days before the expiry date and says when it has expired', () => {
    expect(tokenExpiryWarning(null, NOW)).toBeNull();
    expect(tokenExpiryWarning(new Date(NOW + 20 * DAY).toISOString(), NOW)).toBeNull();
    expect(tokenExpiryWarning(new Date(NOW + 14 * DAY).toISOString(), NOW)).toMatchObject({ expired: false, daysLeft: 14 });
    expect(tokenExpiryWarning(new Date(NOW + 2 * 60 * 60 * 1000).toISOString(), NOW)).toMatchObject({ expired: false, daysLeft: 1 });
    expect(tokenExpiryWarning(new Date(NOW - DAY).toISOString(), NOW)).toMatchObject({ expired: true, daysLeft: 0 });
  });

  it('shows on the page: amber before, red after expiry, nothing when GitHub is disconnected', async () => {
    const connection = (expiresAt: string | null) => ({
      connected: true,
      connection: {
        id: 'c1',
        authType: 'fine_grained_pat' as const,
        accountLogin: 'octo',
        accountType: 'User',
        repoOwner: 'acme',
        repoName: 'theme',
        defaultBranch: 'main',
        tokenExpiresAt: expiresAt,
        lastVerifiedAt: null,
        createdAt: '2026-01-01T00:00:00Z',
      },
    });
    githubConnectionChanged(connection(new Date(Date.now() + 5 * DAY).toISOString()));
    const { container } = render(
      <MemoryRouter>
        <TokenExpiryBanner />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelector('s-banner[tone="warning"]')).not.toBeNull());
    expect(container.querySelector('s-banner')!.getAttribute('heading')).toMatch(/^The GitHub key expires in [45] days$/);

    githubConnectionChanged(connection(new Date(Date.now() - DAY).toISOString()));
    await waitFor(() => expect(container.querySelector('s-banner[heading="The GitHub key has expired"]')).not.toBeNull());
    expect(container.querySelector('s-banner')!.getAttribute('tone')).toBe('critical');

    githubConnectionChanged({ connected: false, connection: null });
    await waitFor(() => expect(container.querySelector('s-banner')).toBeNull());
  });
});

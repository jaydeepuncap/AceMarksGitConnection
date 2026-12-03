import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ErrorBanner } from '../../app/components/ErrorBanner';
import { LoadingState } from '../../app/components/LoadingState';
import { ApiClientError } from '../../app/lib/api-client';
import type * as ApiClientModule from '../../app/lib/api-client';
import SyncHistory from '../../app/routes/SyncHistory';

vi.mock('../../app/lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClientModule>();
  return {
    ...actual,
    api: {
      github: {
        repositories: vi.fn(),
        branches: vi.fn().mockResolvedValue({ items: [], page: 1, perPage: 100, hasNextPage: false }),
      },
      settings: {
        get: vi.fn().mockResolvedValue({ shop: {}, settings: { defaultRepository: null } }),
        update: vi.fn(),
      },
      themes: { list: vi.fn().mockResolvedValue([]) },
      mappings: { list: vi.fn().mockResolvedValue({ items: [] }), shopifyEdits: vi.fn().mockResolvedValue({ status: 'checked', files: [], total: 0, notChecked: 0, watchingSince: null }) },
      sync: { history: vi.fn(), get: vi.fn(), retry: vi.fn(), restore: vi.fn() },
    },
  };
});
const { api } = await import('../../app/lib/api-client');
const mocked = api as unknown as {
  github: { repositories: ReturnType<typeof vi.fn> };
  settings: { get: ReturnType<typeof vi.fn> };
  sync: { history: ReturnType<typeof vi.fn> };
};

const wrap = (ui: React.ReactNode, path = '/') => render(<MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>);

describe('loading and error states', () => {
  it('renders an accessible loading state', () => {
    wrap(<LoadingState title="Themes" />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();
  });

  it('shows the error message, a code-specific hint and the request ID', () => {
    const err = new ApiClientError(
      400,
      'GITHUB_NOT_CONNECTED',
      'Connect GitHub first',
      undefined,
      undefined,
      'req-123',
    );
    wrap(<ErrorBanner error={err} onRetry={() => undefined} />);
    expect(screen.getByText('Connect GitHub first')).toBeInTheDocument();
    expect(screen.getByText(/Connect a GitHub account in Settings/)).toBeInTheDocument();
    expect(screen.getByText(/req-123/)).toBeInTheDocument();
    expect(screen.getByText('Open settings')).toBeInTheDocument();
  });

  it('shows "already up to date" as an info notice, not an error', () => {
    const err = new ApiClientError(
      409,
      'ALREADY_SYNCED',
      'Dawn is already on 5e41c63 from main',
      undefined,
      undefined,
      'req-9',
    );
    const { container } = wrap(<ErrorBanner error={err} heading="Preview failed" />);
    const banner = container.querySelector('s-banner')!;
    expect(banner.getAttribute('tone')).toBe('info');
    expect(banner.getAttribute('heading')).toBe('Already up to date');
    expect(screen.queryByText(/req-9/)).not.toBeInTheDocument();
  });

  it('explains missing Shopify access with the granted scopes and a Grant access button', () => {
    const err = new ApiClientError(
      403,
      'SHOPIFY_ACCESS_DENIED',
      'Shopify refused this request: [API] This action requires merchant approval for read_themes scope.',
      { reason: '…', grantedScopes: [], requiredScopes: ['read_themes', 'write_themes'] },
    );
    const { container } = wrap(<ErrorBanner error={err} />);
    expect(container.querySelector('s-banner')!.getAttribute('heading')).toBe('Shopify access needs approval');
    expect(
      screen.getByText('This store granted: no access · The app needs: read_themes, write_themes'),
    ).toBeInTheDocument();
    expect(screen.getByText('Grant access')).toBeInTheDocument();
  });

  it('renders nothing without an error', () => {
    const { container } = wrap(<ErrorBanner error={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

const DETAIL = {
  id: 'a237643b-25d7-43af-a214-5266c0a5226d',
  repository: 'acme/theme',
  branch: 'UI-chages',
  commitSha: 'd818759' + '0'.repeat(33),
  commitMessage: 'Fix the upload issue',
  themeId: 'gid://shopify/OnlineStoreTheme/190367367473',
  themeName: 'Copy of Dawn',
  themeRole: 'UNPUBLISHED',
  strategy: 'selected_commits',
  status: 'succeeded',
  filesChanged: 1,
  filesSucceeded: 1,
  filesFailed: 0,
  filesSkipped: 0,
  filesIgnored: 0,
  errorDetails: null,
  attempt: 1,
  initiatedAt: '2026-11-19T10:59:03Z',
  startedAt: '2026-11-19T10:59:03Z',
  completedAt: '2026-11-19T10:59:06Z',
  canRetry: false,
  baseSha: '5e41c63' + '0'.repeat(33),
  commitsIncluded: [
    { sha: '2b69c0d' + '0'.repeat(33), shortSha: '2b69c0d', message: 'Add the slide show section' },
    { sha: 'd818759' + '0'.repeat(33), shortSha: 'd818759', message: 'Fix the upload issue' },
  ],
  backedUp: 1,
  allowDeletes: false,
  canRestore: false,
  restoredAt: null,
  restoredFiles: 0,
  operations: [
    {
      id: 'op1',
      path: 'sections/review-slide-show.liquid',
      action: 'upsert',
      status: 'succeeded',
      changeType: 'modified',
      previousPath: null,
      skipReason: null,
      sourceCommitSha: 'd818759' + '0'.repeat(33),
      attempts: 1,
      lastAttemptAt: null,
      failure: null,
    },
  ],
};

describe('pages', () => {
  it('Sync details shows the result, counts, included commits and files', async () => {
    (api.sync.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(DETAIL);
    const { container } = wrap(<SyncHistory />, '/sync-history?id=a237643b-25d7-43af-a214-5266c0a5226d');
    expect(await screen.findByText('Update complete', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText('Copy of Dawn is now on d818759 · Fix the upload issue.')).toBeInTheDocument();
    // Files tab first: counts and the file; the commits and summary are one click away.
    expect(screen.getByText('Review slide show section')).toBeInTheDocument();
    expect(screen.getByText('1 backed up')).toBeInTheDocument();
    expect(screen.getByText('Multiple commits · 2 commits · 1 of 1 file updated · took 3s')).toBeInTheDocument();
    expect(screen.queryByText('Add the slide show section')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Updates included (2)'));
    expect(await screen.findByText('Add the slide show section')).toBeInTheDocument();
    expect(screen.getByText('Theme is on this')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Summary'));
    expect(await screen.findByText('Job ID')).toBeInTheDocument();
    expect(container.querySelector('s-button[href="shopify://admin/themes/190367367473/editor"]')).not.toBeNull();
  });

  it('Undo shows files changed in Shopify after the sync and offers "Undo anyway"', async () => {
    const syncGet = api.sync.get as unknown as ReturnType<typeof vi.fn>;
    const base = DETAIL;
    syncGet.mockResolvedValue({ ...base, canRestore: true });
    const restore = api.sync.restore as unknown as ReturnType<typeof vi.fn>;
    restore.mockRejectedValueOnce(
      new ApiClientError(422, 'DIRECT_EDITS_FOUND', '1 file(s) were changed again in Shopify since.', {
        files: [{ path: 'sections/review-slide-show.liquid', kind: 'edited', updatedAt: '2026-11-20T09:00:00Z' }],
      }),
    );
    restore.mockResolvedValueOnce({ ...base, status: 'succeeded', canRestore: false, restoredAt: '2026-11-21T09:00:00Z' });
    const { container } = wrap(<SyncHistory />, '/sync-history?id=a237643b-25d7-43af-a214-5266c0a5226d');
    fireEvent.click(await screen.findByText('Undo this sync', {}, { timeout: 5000 }));
    const confirm = [...container.querySelectorAll('s-button[slot="primary-action"]')].find((b) => b.textContent === 'Undo sync')!;
    fireEvent.click(confirm);
    await waitFor(() => expect(container.querySelector('s-banner[heading="Files were changed in Shopify after this sync"]')).not.toBeNull());
    expect(screen.getByText(/sections\/review-slide-show\.liquid was edited/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Undo anyway'));
    await waitFor(() => expect(restore).toHaveBeenLastCalledWith('a237643b-25d7-43af-a214-5266c0a5226d', { acceptDirectEdits: true }));
  }, 15000);

  it('Sync history shows a message instead of an empty table', async () => {
    mocked.sync.history.mockResolvedValueOnce({ items: [], page: 1, perPage: 20, hasNextPage: false });
    const { container } = wrap(<SyncHistory />, '/sync-history');
    expect(await screen.findByText('No syncs yet', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText('Go to Theme mapping')).toBeInTheDocument();
    expect(container.querySelector('s-table')).toBeNull();
  });

  it('Sync history lists runs with their status', async () => {
    mocked.sync.history.mockResolvedValue({
      items: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          repository: 'acme/theme',
          branch: 'main',
          commitSha: 'b'.repeat(40),
          commitMessage: 'Update header\n\nbody',
          themeId: 'gid://shopify/OnlineStoreTheme/1',
          themeName: 'Dev copy',
          themeRole: 'UNPUBLISHED',
          strategy: 'commit_changes',
          status: 'partially_failed',
          filesChanged: 3,
          filesSucceeded: 2,
          filesFailed: 1,
          filesSkipped: 0,
          filesIgnored: 0,
          errorDetails: { code: 'FILES_FAILED', message: '1 file(s) failed to sync' },
          attempt: 1,
          initiatedAt: '2026-01-01T00:00:00Z',
          startedAt: null,
          completedAt: null,
          canRetry: true,
          baseSha: null,
          commitsIncluded: [],
          backedUp: 0,
          allowDeletes: false,
          canRestore: false,
          restoredAt: null,
          restoredFiles: 0,
        },
      ],
      page: 1,
      perPage: 20,
      hasNextPage: false,
    });
    wrap(<SyncHistory />, '/sync-history');
    await waitFor(() => expect(screen.getByText('bbbbbbb')).toBeInTheDocument());
    expect(screen.getByText('Update header')).toBeInTheDocument();
    expect(screen.getAllByText('Partially failed').length).toBeGreaterThan(0);
    // File counts are on the sync's own page, not in the list.
    expect(screen.queryByText(/ok · .* failed/)).not.toBeInTheDocument();
    expect(screen.getAllByText('Single commit').length).toBeGreaterThan(1); // type column + filter option
    // A retryable sync's row action is a Retry button; the job ID is not shown in the list.
    expect(screen.getByText('Retry')).toBeInTheDocument();
    expect(screen.queryByText(/^Job /)).not.toBeInTheDocument();
  });
});

describe('themeFileLabel', () => {
  it('turns theme paths into readable names', async () => {
    const { themeFileLabel } = await import('../../app/lib/format');
    expect(themeFileLabel('sections/cart.liquid')).toBe('Cart section');
    expect(themeFileLabel('snippets/cart-item.liquid')).toBe('Cart item snippet');
    expect(themeFileLabel('blocks/cart-item.liquid')).toBe('Cart item block');
    expect(themeFileLabel('templates/customers/account.json')).toBe('Customers account template');
    expect(themeFileLabel('assets/cart.css')).toBe('cart.css');
  });
});

describe('Review before a full sync', () => {
  it('asks to confirm replacing code in a theme the app never synced', async () => {
    const { ConfirmSyncModal } = await import('../../app/components/ConfirmSyncModal');
    const preview = {
      syncId: 's1',
      expiresAt: '2026-11-20T12:00:00Z',
      base: null,
      commitsIncluded: [],
      conflicts: [],
      repository: 'acme/theme',
      branch: 'main',
      commit: { sha: 'a'.repeat(40), message: 'Dawn 16.2.0' },
      theme: {
        id: 'gid://shopify/OnlineStoreTheme/1',
        numericId: '1',
        name: 'Copy of Dawn',
        role: 'UNPUBLISHED',
        isLive: false,
        writable: true,
      },
      strategy: 'full_snapshot',
      requiresLiveConfirmation: false,
      summary: { creates: 0, updates: 204, deletes: 0, skipped: 0, ignored: 0, total: 204 },
      warnings: [],
      checks: {
        code: { status: 'passed', filesChecked: 0, filesDeferred: 0, issues: [] },
        directEdits: { status: 'skipped', files: [], note: null },
      },
      operations: [],
    };
    const { container } = wrap(
      <ConfirmSyncModal
        open
        preview={preview as never}
        submitting={false}
        error={null}
        onClose={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(container.querySelector('s-banner[heading="This replaces existing code in Copy of Dawn"]')).not.toBeNull();
    const confirm = container.querySelector('s-button[slot="primary-action"]')!;
    expect(confirm.hasAttribute('disabled')).toBe(true);
    const ack = [...container.querySelectorAll('s-checkbox')].find(
      (c) => c.getAttribute('label') === 'Replace the existing code in Copy of Dawn',
    ) as HTMLElement & { checked?: boolean };
    ack.checked = true;
    fireEvent(ack, new Event('change', { bubbles: true }));
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
  });

  it('says which files could not be checked for Shopify edits and asks before replacing them', async () => {
    const { ConfirmSyncModal } = await import('../../app/components/ConfirmSyncModal');
    const preview = {
      syncId: 's2',
      expiresAt: '2026-12-03T12:00:00Z',
      base: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', message: 'Previous update' },
      commitsIncluded: [],
      conflicts: [],
      repository: 'acme/theme',
      branch: 'main',
      commit: { sha: 'a'.repeat(40), message: 'Homepage heading' },
      theme: { id: 'gid://shopify/OnlineStoreTheme/1', numericId: '1', name: 'Copy of Dawn', role: 'UNPUBLISHED', isLive: false, writable: true },
      strategy: 'full_snapshot',
      requiresLiveConfirmation: false,
      summary: { creates: 0, updates: 40, deletes: 0, skipped: 0, ignored: 0, total: 40 },
      warnings: [],
      checks: {
        code: { status: 'passed', filesChecked: 3, filesDeferred: 0, issues: [] },
        directEdits: {
          status: 'warning',
          files: [],
          note: '2 file(s) could not be checked for edits made in Shopify, so they may hold such edits.',
          notChecked: { count: 2, paths: ['sections/footer.liquid', 'templates/index.json'] },
        },
      },
      operations: [],
    };
    const { container } = wrap(
      <ConfirmSyncModal open preview={preview as never} submitting={false} error={null} onClose={() => undefined} onConfirm={() => undefined} />,
    );
    expect(container.querySelector('s-banner[heading="Some files could not be checked for edits made in Shopify"]')).not.toBeNull();
    expect(container.textContent).toContain('sections/footer.liquid, templates/index.json');
    expect(container.textContent).not.toContain('no direct edits in Shopify');
    const confirm = container.querySelector('s-button[slot="primary-action"]')!;
    expect(confirm.hasAttribute('disabled')).toBe(true);
    const replace = [...container.querySelectorAll('s-checkbox')].find(
      (c) => c.getAttribute('label') === 'Replace these files with the repository version',
    ) as HTMLElement & { checked?: boolean };
    replace.checked = true;
    fireEvent(replace, new Event('change', { bubbles: true }));
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
  });

  it('asks before applying a commit again that was undone', async () => {
    const { ConfirmSyncModal } = await import('../../app/components/ConfirmSyncModal');
    const onConfirm = vi.fn();
    const preview = {
      syncId: 's3',
      expiresAt: '2026-12-03T12:00:00Z',
      base: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', message: 'Previous update' },
      commitsIncluded: [{ sha: 'c'.repeat(40), shortSha: 'ccccccc', message: 'New cart drawer' }],
      conflicts: [],
      repository: 'acme/theme',
      branch: 'main',
      commit: { sha: 'c'.repeat(40), message: 'New cart drawer' },
      theme: { id: 'gid://shopify/OnlineStoreTheme/1', numericId: '1', name: 'Copy of Dawn', role: 'UNPUBLISHED', isLive: false, writable: true },
      strategy: 'since_last_sync',
      requiresLiveConfirmation: false,
      summary: { creates: 0, updates: 2, deletes: 0, skipped: 0, ignored: 0, total: 2 },
      warnings: [],
      checks: {
        code: { status: 'passed', filesChecked: 2, filesDeferred: 0, issues: [] },
        directEdits: { status: 'passed', files: [], note: null, notChecked: { count: 0, paths: [] } },
        undoneCommits: [{ sha: 'c'.repeat(40), shortSha: 'ccccccc', message: 'New cart drawer', undoneAt: '2026-12-02T10:00:00Z' }],
      },
      operations: [],
    };
    const { container } = wrap(
      <ConfirmSyncModal open preview={preview as never} submitting={false} error={null} onClose={() => undefined} onConfirm={onConfirm} />,
    );
    expect(container.querySelector('s-banner[heading="This applies changes that were undone"]')).not.toBeNull();
    expect(container.textContent).toContain('ccccccc New cart drawer — undone on');
    const confirm = container.querySelector('s-button[slot="primary-action"]')! as HTMLElement;
    expect(confirm.hasAttribute('disabled')).toBe(true);
    const ack = [...container.querySelectorAll('s-checkbox')].find(
      (c) => c.getAttribute('label') === 'I know this was undone and want to apply it again',
    ) as HTMLElement & { checked?: boolean };
    ack.checked = true;
    fireEvent(ack, new Event('change', { bubbles: true }));
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({ reapplyUndone: true });
  });
});

describe('directEditText', () => {
  it('says how a file was changed in Shopify', async () => {
    const { directEditText } = await import('../../app/components/ConfirmSyncModal');
    expect(directEditText({ path: 'snippets/a.liquid', updatedAt: null, kind: 'deleted' })).toBe('was deleted in Shopify');
    expect(directEditText({ path: 'snippets/a.liquid', updatedAt: null, kind: 'added' })).toBe('was added in Shopify');
    expect(directEditText({ path: 'snippets/a.liquid', updatedAt: null })).toBe('was changed in Shopify');
    expect(directEditText({ path: 'snippets/a.liquid', updatedAt: '2026-12-03T10:00:00Z', kind: 'edited' })).toMatch(/^was edited on /);
  });
});

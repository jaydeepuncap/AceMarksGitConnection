import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AppLayout } from '../components/AppLayout';
import { ConfirmSyncModal, directEditText } from '../components/ConfirmSyncModal';
import { ErrorBanner } from '../components/ErrorBanner';
import { LoadingState } from '../components/LoadingState';
import { BranchThemeTitle } from '../components/Common';
import { api } from '../lib/api-client';
import { showToast } from '../lib/app-bridge';
import { firstLine, formatDate, SYNC_STATUS_BADGE, syncTypeLabel, themeFileLabel } from '../lib/format';
import { useApiQuery, useMutation } from '../lib/hooks';
import type { DirectEdit, FieldEvent, SyncOperation, SyncPreview, SyncStatus, SyncStrategy, ThemeRole } from '../lib/types';
import type { Tone } from '../lib/format';
import {
  Badge,
  Banner,
  Box,
  Button,
  Checkbox,
  Divider,
  Grid,
  Heading,
  Icon,
  IndexTable,
  IndexTableCell,
  IndexTableRow,
  Link,
  Modal,
  Option,
  Paragraph,
  ProgressBar,
  Section,
  Select,
  Stack,
  Tabs,
  Text,
  TextField,
} from '../components/ui';
import { ViewSyncButton } from '../components/ViewSyncButton';

type DetailTab = 'files' | 'commits' | 'summary';

const PER_PAGE = 20;
const POLL_MS = 2000;
const ACTIVE: SyncStatus[] = ['queued', 'running'];

const OP_BADGE: Record<SyncOperation['status'], { label: string; tone: Tone }> = {
  pending: { label: 'Pending', tone: 'info' },
  succeeded: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'critical' },
  skipped: { label: 'Skipped', tone: 'neutral' },
};

/**
 * Confirmation for retry / restore. On the live theme the user must type the
 * theme's exact name (the server enforces the same rule).
 */
function ConfirmActionModal({
  open,
  heading,
  message,
  actionLabel,
  themeName,
  requireName,
  pending,
  onClose,
  onConfirm,
}: {
  open: boolean;
  heading: string;
  message: string;
  actionLabel: string;
  themeName: string;
  requireName: boolean;
  pending: boolean;
  onClose: () => void;
  onConfirm: (name?: string) => void;
}) {
  const [name, setName] = useState('');
  useEffect(() => {
    if (!open) setName('');
  }, [open]);
  return (
    <Modal id="confirm-action-modal" open={open} heading={heading} onHide={onClose}>
      <Stack gap="base">
        <Paragraph>{message}</Paragraph>
        {requireName && (
          <TextField
            label={`This is your live theme. Type "${themeName}" to confirm`}
            value={name}
            autocomplete="off"
            onInput={(event: FieldEvent) => setName(event.currentTarget.value)}
          />
        )}
      </Stack>
      <Button
        slot="primary-action"
        variant="primary"
        tone="critical"
        disabled={requireName && name !== themeName}
        loading={pending}
        onClick={() => onConfirm(requireName ? name : undefined)}
      >
        {actionLabel}
      </Button>
      <Button slot="secondary-actions" onClick={onClose}>
        Cancel
      </Button>
    </Modal>
  );
}

/** Client guide, section 7: what each option on an incomplete update is for. */
const INCOMPLETE_OPTIONS: { option: string; when: string }[] = [
  {
    option: 'Retry Failed Files',
    when: 'A temporary issue, such as Shopify being busy. Only the failed files are tried again.',
  },
  {
    option: 'Run Full Update Again',
    when: 'The theme was changed in the meantime, or you want a complete fresh check.',
  },
  { option: 'Restore Backup', when: 'You want the theme back exactly as it was before this update.' },
  { option: 'Ask your developer', when: 'The file has a code error. Once it is fixed, you apply the new update.' },
];

function SyncDetail({ id, onBack, onOpen }: { id: string; onBack: () => void; onOpen: (id: string) => void }) {
  const run = useApiQuery(() => api.sync.get(id), [id]);
  const retry = useMutation(api.sync.retry);
  const restore = useMutation(api.sync.restore);
  const rerunPreview = useMutation(api.sync.preview);
  const rerunConfirm = useMutation(api.sync.confirm);
  const [confirmAction, setConfirmAction] = useState<'retry' | 'restore' | null>(null);
  const [restoreProgress, setRestoreProgress] = useState<{ done: number; total: number } | null>(null);
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [showSkipped, setShowSkipped] = useState(false);
  const [tab, setTab] = useState<DetailTab>('files');
  /** Theme name typed for a live theme's Undo, reused for "Undo anyway". */
  const [undoName, setUndoName] = useState<string | undefined>(undefined);
  // Undo found files changed in Shopify after the sync: close the dialog and show them on the page.
  const editsBeforeUndo =
    restore.error?.code === 'DIRECT_EDITS_FOUND'
      ? ((restore.error.details as { files?: DirectEdit[] } | undefined)?.files ?? [])
      : null;
  const editsFound = editsBeforeUndo !== null;
  useEffect(() => {
    if (editsFound) setConfirmAction(null);
  }, [editsFound]);

  // Poll while the background job is active; the Worker also resumes stalled
  // runs on these reads when no queue is configured.
  const active = run.data ? ACTIVE.includes(run.data.status) : false;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      api.sync
        .get(id)
        .then(run.setData)
        .catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [active, id, run.setData]);

  if (run.loading && !run.data) return <LoadingState title="Sync details" />;
  const data = run.data;

  const live = data?.themeRole === 'MAIN';
  const liveBody = (confirmThemeName?: string) =>
    confirmThemeName ? { confirmLiveTheme: true, confirmThemeName } : {};

  const doRetry = async (confirmThemeName?: string) => {
    const result = await retry.run(id, liveBody(confirmThemeName));
    if (result) {
      setConfirmAction(null);
      showToast('Retry started');
      run.reload();
    }
  };

  /** Restore / undo runs in steps (Cloudflare request limit): repeat until every file is back. */
  const doRestore = async (confirmThemeName?: string, acceptDirectEdits = false) => {
    setUndoName(confirmThemeName);
    const body = { ...liveBody(confirmThemeName), ...(acceptDirectEdits ? { acceptDirectEdits: true } : {}) };
    let result = await restore.run(id, body);
    while (result?.restoreProgress) {
      setRestoreProgress(result.restoreProgress);
      result = await restore.run(id, body);
    }
    setRestoreProgress(null);
    if (result) {
      setConfirmAction(null);
      showToast(result.status === 'succeeded' ? 'Sync undone' : 'Backup restored');
      run.reload();
    } else {
      run.reload();
    }
  };

  /** A fresh preview of the same update: new checks against the theme as it is now. */
  const doRerun = async () => {
    if (!data) return;
    rerunConfirm.clearError();
    const result = await rerunPreview.run({
      repository: data.repository,
      branch: data.branch ?? undefined,
      commitSha: data.commitSha,
      themeId: data.themeId,
      strategy: data.strategy,
      allowDeletes: data.allowDeletes,
    });
    if (result) setPreview(result);
  };

  const confirmRerun = async (confirmation: {
    confirmLiveTheme?: boolean;
    confirmThemeName?: string;
    acceptDirectEdits?: boolean;
    reapplyUndone?: boolean;
  }) => {
    if (!preview) return;
    const started = await rerunConfirm.run({ syncId: preview.syncId, confirm: true, ...confirmation });
    if (started) {
      setPreview(null);
      showToast('Full update started');
      onOpen(started.id);
    }
  };

  const failed = (data?.operations ?? []).filter((op) => op.status === 'failed');
  // A review that could not be prepared: recorded as failed, but nothing was planned or written.
  const previewFailed =
    data?.status === 'failed' && data.filesChanged === 0 && (data.operations ?? []).length === 0 && !!data.errorDetails;
  const incomplete = !previewFailed && (data?.status === 'partially_failed' || data?.status === 'failed');
  // Retrying cannot fix a code error (the developer has to) or a file changed in Shopify after the
  // review (a new review has to show the change first).
  const retryHelps =
    failed.length === 0 || failed.some((op) => op.failure?.kind !== 'code' && op.failure?.kind !== 'edited_in_shopify');
  const editedAfterReview = failed.some((op) => op.failure?.kind === 'edited_in_shopify');

  const operations = (data?.operations ?? []).filter((op) => showSkipped || op.status !== 'skipped');
  // Files written or failed so far (live while the update runs).
  // Files checked so far: every planned file that is no longer pending — written, failed, or found
  // identical in the theme while applying (a full sync skips many of those).
  const pendingFiles = (data?.operations ?? []).filter((op) => op.status === 'pending').length;
  const done = data ? Math.max(0, Math.min(data.filesChanged, data.filesChanged - pendingFiles)) : 0;
  const unchangedWhileApplying = (data?.operations ?? []).filter(
    (op) => op.status === 'skipped' && op.skipReason === 'Already identical in the theme',
  ).length;

  const themeNumericId = data?.themeId.split('/').pop() ?? '';
  const seconds =
    data?.completedAt && (data.startedAt ?? data.initiatedAt)
      ? Math.max(0, Math.round((Date.parse(data.completedAt) - Date.parse(data.startedAt ?? data.initiatedAt)) / 1000))
      : null;
  const duration = seconds === null ? null : seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)} min`;
  const included = data
    ? data.commitsIncluded.length
      ? data.commitsIncluded
      : [{ sha: data.commitSha, shortSha: data.commitSha.slice(0, 7), message: data.commitMessage ?? '' }]
    : [];
  const summaryRows: [string, ReactNode][] = data
    ? [
        ['Sync type', <Text key="t">{syncTypeLabel(data.strategy)}</Text>],
        [
          'Repository',
          <Link key="r" href={`https://github.com/${data.repository}`} target="_blank">
            {data.repository}
          </Link>,
        ],
        ['Branch', <Text key="b">{data.branch ?? '—'}</Text>],
        ['Started', <Text key="s">{formatDate(data.startedAt ?? data.initiatedAt)}</Text>],
        ['Duration', <Text key="d">{duration ?? '—'}</Text>],
        ['Attempt', <Text key="a">{String(data.attempt)}</Text>],
        [
          'Job ID',
          <Text key="j" color="subdued">
            {data.id.slice(0, 8)}
          </Text>,
        ],
      ]
    : [];
  /** File counts, shown as badges above the files table. */
  const countRows = data
    ? [
        { label: 'Updated', value: data.filesSucceeded, icon: 'check-circle', badge: 'success' },
        { label: 'Failed', value: data.filesFailed, icon: 'alert-circle', badge: 'critical' },
        {
          label: 'Unchanged',
          value: Math.max(0, data.filesSkipped - data.filesIgnored),
          icon: 'minus-circle',
          badge: 'neutral',
        },
        { label: 'Ignored', value: data.filesIgnored, icon: 'hide', badge: 'neutral' },
        { label: 'Backed up', value: data.backedUp, icon: 'save', badge: 'info' },
      ]
    : [];
  const onCommit = data ? `${data.commitSha.slice(0, 7)} · ${firstLine(data.commitMessage)}` : '';
  /** The result at a glance: icon, heading, one line and a note on what to do next. */
  const hero: { icon: string; tone: string; heading: string; text: string; note?: string } = !data
    ? { icon: 'clock', tone: 'auto', heading: 'Sync details', text: '' }
    : active
      ? {
          icon: 'clock',
          tone: 'info',
          heading: data.status === 'queued' ? 'Starting the update…' : 'Updating…',
          text: `${data.themeName} is being updated to ${onCommit}.`,
        }
      : data.restoredAt
        ? {
            icon: 'undo',
            tone: 'info',
            heading: data.status === 'succeeded' ? 'Sync undone' : 'Backup restored',
            text: `${data.themeName} is back as it was before this update (${data.restoredFiles} file(s), ${formatDate(data.restoredAt)}).`,
          }
        : data.status === 'succeeded'
          ? {
              icon: 'check-circle',
              tone: 'success',
              heading: 'Update complete',
              text: `${data.themeName} is now on ${onCommit}.`,
              note: live
                ? 'This is your live theme: customers see the update now.'
                : 'Preview the theme in Shopify. When you are happy with it, publish it as usual — the app never publishes a theme on its own.',
            }
          : previewFailed
            ? {
                icon: 'alert-circle',
                tone: 'critical',
                heading: 'The review could not be prepared',
                text: data.errorDetails?.message ?? 'Something went wrong while preparing the review.',
                note: 'Nothing in the theme was changed. Prepare the review again; if it keeps failing, share the request details with support.',
              }
            : incomplete
              ? {
                  icon: 'alert-circle',
                  tone: 'critical',
                  heading: 'Update incomplete',
                  text: `${data.filesSucceeded} of ${data.filesChanged} files were updated. See what failed and your options below.`,
                }
              : {
                  icon: 'clock',
                  tone: 'auto',
                  heading: SYNC_STATUS_BADGE[data.status].label,
                  text: `${data.themeName} · ${onCommit}`,
                };

  return (
    <AppLayout
      title={data ? `Sync ${data.commitSha.slice(0, 7)} → ${data.themeName}` : 'Sync details'}
      backAction={{ content: 'Sync history', onAction: onBack }}
      secondaryActions={[{ content: 'Refresh', onAction: run.reload }]}
      banners={
        <>
          <ErrorBanner error={run.error} onRetry={run.reload} />
          <ErrorBanner error={retry.error} heading="Retry failed" onDismiss={retry.clearError} />
          {editsBeforeUndo ? (
            <Banner
              tone="warning"
              heading="Files were changed in Shopify after this sync"
              secondaryActions={[
                { label: 'Undo anyway', onClick: () => void doRestore(undoName, true) },
                { label: 'Cancel', onClick: restore.clearError },
              ]}
            >
              {editsBeforeUndo.map((f) => (
                <Paragraph key={f.path}>{`${f.path} ${directEditText(f)}.`}</Paragraph>
              ))}
              <Paragraph>
                Undo puts back the version from before the sync, so these changes (for example an accessibility fix) would be lost. Copy them into GitHub first, or choose Undo anyway.
              </Paragraph>
            </Banner>
          ) : (
            <ErrorBanner
              error={restore.error}
              heading="Backup could not be fully restored"
              onDismiss={restore.clearError}
            />
          )}
          <ErrorBanner
            error={rerunPreview.error}
            heading="The full update could not be prepared"
            onDismiss={rerunPreview.clearError}
          />
          {data?.errorDetails && !incomplete && !previewFailed && (
            <Banner tone="critical" heading={data.errorDetails.code}>
              <Paragraph>{data.errorDetails.message}</Paragraph>
            </Banner>
          )}
        </>
      }
    >
      {data && (
        <Stack gap="base">
          <Section heading="Result">
            <Badge slot="secondary-actions" tone={SYNC_STATUS_BADGE[data.status].tone}>
              {SYNC_STATUS_BADGE[data.status].label}
            </Badge>
            <Stack gap="base">
              <Box padding="base" borderRadius="base" background="subdued">
                <Stack direction="inline" gap="base" alignItems="center">
                  <Icon type={hero.icon} tone={hero.tone} />
                  <Stack gap="small-100">
                    <Heading>{hero.heading}</Heading>
                    <Text>{hero.text}</Text>
                  </Stack>
                </Stack>
              </Box>
              {active && (
                <Stack gap="small-200">
                  <ProgressBar progress={(done / Math.max(1, data.filesChanged)) * 100} tone="info" />
                  <Text color="subdued">
                    {`${Math.round((done / Math.max(1, data.filesChanged)) * 100)}% · ${done} of ${data.filesChanged} files checked · ${data.filesSucceeded} updated${unchangedWhileApplying ? ` · ${unchangedWhileApplying} already identical` : ''}. Each file is backed up right before it changes; you can leave this page.`}
                  </Text>
                </Stack>
              )}
              <Divider />
              <Stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                <BranchThemeTitle
                  branch={data.branch ?? '—'}
                  themeName={data.themeName}
                  role={data.themeRole as ThemeRole}
                />
                <Button variant="primary" icon="external" href={`shopify://admin/themes/${themeNumericId}/editor`}>
                  Open in theme editor
                </Button>
              </Stack>
              <Text color="subdued">
                {`${syncTypeLabel(data.strategy)} · ${included.length} commit${included.length === 1 ? '' : 's'} · ${data.filesSucceeded} of ${data.filesChanged} file${data.filesChanged === 1 ? '' : 's'} updated${duration ? ` · took ${duration}` : ''}`}
              </Text>
              {hero.note && <Text color="subdued">{hero.note}</Text>}
              {data.status === 'succeeded' && !data.restoredAt && (data.canRestore || data.restoreNote) && (
                <Stack direction="inline" gap="small-200" alignItems="center">
                  <Button
                    tone="critical"
                    icon="undo"
                    disabled={!data.canRestore}
                    loading={restore.pending}
                    onClick={() => setConfirmAction('restore')}
                  >
                    {data.restoreProgress ? 'Continue undo' : 'Undo this sync'}
                  </Button>
                  <Text color="subdued">
                    {data.restoreNote ??
                      'Puts every file back as it was before this sync (backups are kept for 30 days).'}
                  </Text>
                </Stack>
              )}
              {previewFailed && (
                <Stack direction="inline">
                  <Button variant="primary" icon="refresh" loading={rerunPreview.pending} onClick={doRerun}>
                    Prepare the review again
                  </Button>
                </Stack>
              )}
            </Stack>
          </Section>

          {data && incomplete && (
            <Section heading={data.restoredAt ? 'Backup restored' : 'What went wrong'}>
              <Stack gap="base">
                {data.restoredAt ? (
                  <Banner tone="info" heading="Backup restored">
                    <Paragraph>
                      {`${data.themeName} is back exactly as it was before this update (${data.restoredFiles} file(s), ${formatDate(data.restoredAt)}). Run the full update again when you are ready.`}
                    </Paragraph>
                  </Banner>
                ) : (
                  <Banner
                    tone="critical"
                    heading={`Update incomplete · ${data.filesSucceeded} of ${data.filesChanged} files updated`}
                  >
                    <Paragraph>
                      The theme is not marked as updated until every file succeeds.
                      {data.errorDetails && data.errorDetails.code !== 'FILES_FAILED'
                        ? ` ${data.errorDetails.message}`
                        : ''}
                    </Paragraph>
                  </Banner>
                )}

                {failed.length > 0 && (
                  <Stack gap="small-200">
                    {failed.map((op) => (
                      <Grid
                        key={op.id}
                        gridTemplateColumns="minmax(0, 1fr) minmax(0, 1.4fr)"
                        gap="small-200"
                        alignItems="start"
                      >
                        <Stack gap="none">
                          <Text type="strong">
                            <Text tone="critical">×</Text> {themeFileLabel(op.path)}
                          </Text>
                          <Text color="subdued">{op.path}</Text>
                        </Stack>
                        <Stack gap="none">
                          <Text>{op.failure?.reason ?? 'Could not be updated'}</Text>
                          {op.failure?.detail && <Text color="subdued">{op.failure.detail}</Text>}
                        </Stack>
                      </Grid>
                    ))}
                  </Stack>
                )}

                <Text>
                  {`${data.themeName} remains on `}
                  <Text type="strong">{data.baseSha ? data.baseSha.slice(0, 7) : 'its previous version'}</Text>
                  <Text color="subdued">{data.baseSha ? ' (its last synced commit)' : ''}</Text>
                </Text>

                <Stack direction="inline" gap="small-200" justifyContent="end">
                  {!data.restoredAt && (
                    <Button
                      disabled={!data.canRestore}
                      loading={restore.pending}
                      onClick={() => setConfirmAction('restore')}
                    >
                      Restore Backup
                    </Button>
                  )}
                  <Button loading={rerunPreview.pending} onClick={doRerun}>
                    Run Full Update Again
                  </Button>
                  {!data.restoredAt && (
                    <Button
                      variant="primary"
                      disabled={!data.canRetry || !retryHelps}
                      loading={retry.pending}
                      onClick={() => (live ? setConfirmAction('retry') : doRetry())}
                    >
                      Retry Failed Files
                    </Button>
                  )}
                </Stack>
                {editedAfterReview && !data.restoredAt && (
                  <Text color="subdued">
                    Some files were changed in Shopify after the review, so they were left as they are. If the change
                    should stay (for example an accessibility fix), copy it into GitHub; then start a new review.
                  </Text>
                )}
                {!retryHelps && !editedAfterReview && !data.restoredAt && (
                  <Text color="subdued">
                    Every failed file has a code error: ask your developer to fix it, then apply the new update.
                  </Text>
                )}

                <IndexTable
                  variant="auto"
                  columns={[
                    { title: 'Option', listSlot: 'primary' },
                    { title: 'When to use it', listSlot: 'secondary' },
                  ]}
                  rows={INCOMPLETE_OPTIONS.map((o) => (
                    <IndexTableRow key={o.option}>
                      <IndexTableCell>
                        <Text type="strong">{o.option}</Text>
                      </IndexTableCell>
                      <IndexTableCell>{o.when}</IndexTableCell>
                    </IndexTableRow>
                  ))}
                />
                <Banner tone="info">
                  <Paragraph>Temporary issues are usually retried automatically before you see any message.</Paragraph>
                </Banner>
              </Stack>
            </Section>
          )}

          <Tabs
            tabs={[
              { id: 'files', label: `Files (${operations.length})`, icon: 'file' },
              { id: 'commits', label: `Updates included (${included.length})`, icon: 'git-commit' },
              { id: 'summary', label: 'Summary', icon: 'info' },
            ]}
            selected={tab}
            onSelect={(next: DetailTab) => setTab(next)}
          />

          {tab === 'files' && (
            <Section heading={`Files (${operations.length})`}>
              <Checkbox
                slot="secondary-actions"
                label="Show unchanged and ignored files"
                checked={showSkipped}
                onChange={(event: FieldEvent) => setShowSkipped(event.currentTarget.checked)}
              />
              <Stack gap="base">
                <Stack direction="inline" gap="small-200">
                  {countRows.map((row) => (
                    <Badge key={row.label} tone={row.value ? row.badge : 'neutral'} icon={row.icon}>
                      {`${row.value} ${row.label.toLowerCase()}`}
                    </Badge>
                  ))}
                </Stack>
                <IndexTable
                  variant="auto"
                  columns={[
                    { title: 'File', listSlot: 'primary' },
                    { title: 'Change', listSlot: 'inline' },
                    { title: 'From commit', listSlot: 'labeled' },
                    { title: 'Result', listSlot: 'secondary' },
                  ]}
                  rows={operations.map((op) => (
                    <IndexTableRow key={op.id}>
                      <IndexTableCell>
                        <Stack gap="none">
                          <Text type="strong">{themeFileLabel(op.path)}</Text>
                          <Text color="subdued">
                            {op.previousPath ? `${op.path} (renamed from ${op.previousPath})` : op.path}
                          </Text>
                        </Stack>
                      </IndexTableCell>
                      <IndexTableCell>
                        <Badge tone={op.action === 'delete' ? 'critical' : 'info'}>
                          {op.action === 'delete' ? 'Deleted' : op.changeType === 'added' ? 'Added' : 'Updated'}
                        </Badge>
                      </IndexTableCell>
                      <IndexTableCell>
                        <Text color="subdued">{(op.sourceCommitSha ?? data?.commitSha ?? '').slice(0, 7) || '—'}</Text>
                      </IndexTableCell>
                      <IndexTableCell>
                        <Stack gap="none">
                          <Stack direction="inline">
                            <Badge tone={OP_BADGE[op.status].tone}>{OP_BADGE[op.status].label}</Badge>
                          </Stack>
                          {(op.failure || op.skipReason) && (
                            <Text color="subdued">
                              {op.failure ? `${op.failure.reason} · ${op.failure.detail}` : op.skipReason}
                            </Text>
                          )}
                          {op.attempts > 1 && <Text color="subdued">{`${op.attempts} attempts`}</Text>}
                        </Stack>
                      </IndexTableCell>
                    </IndexTableRow>
                  ))}
                />
              </Stack>
              {operations.length === 0 && (
                <Paragraph color="subdued">
                  {showSkipped
                    ? 'No files in this update.'
                    : 'No files changed. Tick "Show unchanged and ignored files" to see the rest.'}
                </Paragraph>
              )}
            </Section>
          )}

          {tab === 'commits' && (
            <Section heading={`Updates included (${included.length})`}>
              <Stack gap="none">
                {data.baseSha && (
                  <Stack gap="none">
                    <Box paddingBlock="small-200">
                      <Stack direction="inline" gap="small-200" alignItems="center">
                        <Icon type="clock" color="subdued" />
                        <Text color="subdued">{`${data.baseSha.slice(0, 7)} · theme was on this before`}</Text>
                      </Stack>
                    </Box>
                    <Divider />
                  </Stack>
                )}
                {included.map((c, i) => (
                  <Stack key={c.sha} gap="none">
                    <Box paddingBlock="small-200">
                      <Stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
                        <Stack direction="inline" gap="small-200" alignItems="center">
                          <Icon type="git-commit" tone="info" />
                          <Link href={`https://github.com/${data.repository}/commit/${c.sha}`} target="_blank">
                            {c.shortSha}
                          </Link>
                          <Text>{firstLine(c.message)}</Text>
                        </Stack>
                        {c.sha === data.commitSha && data.status === 'succeeded' && (
                          <Badge tone="success" icon="check">
                            Theme is on this
                          </Badge>
                        )}
                      </Stack>
                    </Box>
                    {i < included.length - 1 && <Divider />}
                  </Stack>
                ))}
              </Stack>
            </Section>
          )}

          {tab === 'summary' && (
            <Section heading="Summary">
              <Stack gap="none">
                {summaryRows.map(([label, value], i) => (
                  <Stack key={label} gap="none">
                    <Box paddingBlock="small-200">
                      <Stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                        <Text color="subdued">{label}</Text>
                        {value}
                      </Stack>
                    </Box>
                    {i < summaryRows.length - 1 && <Divider />}
                  </Stack>
                ))}
              </Stack>
            </Section>
          )}
        </Stack>
      )}

      {data && (
        <ConfirmActionModal
          open={confirmAction !== null}
          heading={
            confirmAction === 'restore'
              ? data.status === 'succeeded'
                ? 'Undo this sync?'
                : 'Restore backup?'
              : 'Retry on the live theme'
          }
          message={
            confirmAction === 'restore'
              ? restoreProgress
                ? `Putting files back: ${restoreProgress.done} of ${restoreProgress.total}… Keep this page open.`
                : `Every file this sync changed in ${data.themeName} is put back to the version saved right before it, and files it added are removed. ${data.themeName} ${data.status === 'succeeded' ? 'goes back' : 'stays'} on ${data.baseSha ? data.baseSha.slice(0, 7) : 'its previous version'}.`
              : `This sync targets your live theme ${data.themeName}. Only the failed files are tried again.`
          }
          actionLabel={
            confirmAction === 'restore'
              ? data.status === 'succeeded'
                ? 'Undo sync'
                : 'Restore Backup'
              : 'Retry on live theme'
          }
          themeName={data.themeName}
          requireName={live}
          pending={confirmAction === 'restore' ? restore.pending : retry.pending}
          onClose={() => setConfirmAction(null)}
          onConfirm={(name) => (confirmAction === 'restore' ? doRestore(name) : doRetry(name))}
        />
      )}
      <ConfirmSyncModal
        open={preview !== null}
        preview={preview}
        submitting={rerunConfirm.pending}
        error={rerunConfirm.error?.message ?? null}
        onClose={() => setPreview(null)}
        onConfirm={confirmRerun}
      />
    </AppLayout>
  );
}

const ALL = 'all';
const SYNC_TYPES: SyncStrategy[] = ['full_snapshot', 'commit_changes', 'selected_commits', 'since_last_sync'];

function SyncList({ onOpen }: { onOpen: (id: string) => void }) {
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<SyncStatus | ''>('');
  const [themeId, setThemeId] = useState('');
  const [branch, setBranch] = useState('');
  const [strategy, setStrategy] = useState<SyncStrategy | ''>('');
  const settings = useApiQuery(() => api.settings.get(), []);
  const themes = useApiQuery(() => api.themes.list(), []);
  const repository = settings.data?.settings.defaultRepository ?? '';
  const branches = useApiQuery(() => api.github.branches({ repository, perPage: 100 }), [repository], !!repository);
  const history = useApiQuery(
    () =>
      api.sync.history({
        page,
        perPage: PER_PAGE,
        status: status || undefined,
        themeId: themeId || undefined,
        branch: branch || undefined,
        strategy: strategy || undefined,
      }),
    [page, status, themeId, branch, strategy],
  );
  const filter =
    <T,>(set: (v: T) => void) =>
    (value: T) => {
      set(value);
      setPage(1);
    };
  const filtered = !!(status || themeId || branch || strategy);
  const clearFilters = () => {
    setStatus('');
    setThemeId('');
    setBranch('');
    setStrategy('');
    setPage(1);
  };
  // No rows at all: show a message instead of an empty table.
  const empty = !history.loading && !history.error && (history.data?.items.length ?? 0) === 0 && page === 1;

  return (
    <AppLayout
      title="Sync history"
      secondaryActions={[{ content: 'Refresh', onAction: history.reload }]}
      banners={<ErrorBanner error={history.error} onRetry={history.reload} />}
    >
      <Section heading="Filters">
        <Grid gridTemplateColumns="repeat(auto-fit, minmax(170px, 1fr))" gap="base">
          <Select
            label="Theme"
            value={themeId || ALL}
            onChange={(event: FieldEvent) =>
              filter(setThemeId)(event.currentTarget.value === ALL ? '' : event.currentTarget.value)
            }
          >
            <Option value={ALL}>All themes</Option>
            {(themes.data ?? []).map((t) => (
              <Option key={t.id} value={t.id}>
                {t.name}
              </Option>
            ))}
          </Select>
          <Select
            label="Branch"
            value={branch || ALL}
            onChange={(event: FieldEvent) =>
              filter(setBranch)(event.currentTarget.value === ALL ? '' : event.currentTarget.value)
            }
          >
            <Option value={ALL}>All branches</Option>
            {(branches.data?.items ?? []).map((b) => (
              <Option key={b.name} value={b.name}>
                {b.name}
              </Option>
            ))}
          </Select>
          <Select
            label="Sync type"
            value={strategy || ALL}
            onChange={(event: FieldEvent) =>
              filter(setStrategy)(event.currentTarget.value === ALL ? '' : (event.currentTarget.value as SyncStrategy))
            }
          >
            <Option value={ALL}>All types</Option>
            {SYNC_TYPES.map((t) => (
              <Option key={t} value={t}>
                {syncTypeLabel(t)}
              </Option>
            ))}
          </Select>
          <Select
            label="Status"
            value={status || ALL}
            onChange={(event: FieldEvent) =>
              filter(setStatus)(event.currentTarget.value === ALL ? '' : (event.currentTarget.value as SyncStatus))
            }
          >
            <Option value={ALL}>All statuses</Option>
            {(Object.keys(SYNC_STATUS_BADGE) as SyncStatus[]).map((st) => (
              <Option key={st} value={st}>
                {SYNC_STATUS_BADGE[st].label}
              </Option>
            ))}
          </Select>
        </Grid>
        {filtered && (
          <Button slot="secondary-actions" variant="tertiary" onClick={clearFilters}>
            Clear filters
          </Button>
        )}
      </Section>

      {empty ? (
        <Section accessibilityLabel="Sync history">
          <Box padding="large">
            <Stack gap="base" alignItems="center">
              <Icon type={filtered ? 'filter' : 'clock'} />
              <Heading>{filtered ? 'No syncs match these filters' : 'No syncs yet'}</Heading>
              <Paragraph color="subdued">
                {filtered
                  ? 'Try another theme, branch, sync type or status, or clear the filters to see every sync.'
                  : 'Syncs you run appear here with their status and files. Open a mapping on Theme mapping to run your first sync — you review every change before anything is written.'}
              </Paragraph>
              {filtered ? (
                <Button onClick={clearFilters}>Clear filters</Button>
              ) : (
                <Button variant="primary" onClick={() => navigate('/mappings')}>
                  Go to Theme mapping
                </Button>
              )}
            </Stack>
          </Box>
        </Section>
      ) : (
        <Section padding="none" accessibilityLabel="Sync history">
          <IndexTable
            variant="auto"
            loading={history.loading}
            paginate
            hasPreviousPage={page > 1}
            hasNextPage={!!history.data?.hasNextPage}
            onPreviousPage={() => setPage((p) => Math.max(1, p - 1))}
            onNextPage={() => setPage((p) => p + 1)}
            columns={[
              { title: 'Commits', listSlot: 'primary' },
              { title: 'Repository · branch → theme', listSlot: 'secondary' },
              { title: 'Type', listSlot: 'labeled' },
              { title: 'Status', listSlot: 'inline' },
              { title: 'Started', listSlot: 'labeled' },
              { title: 'Completed', listSlot: 'labeled' },
              { title: 'Details' },
            ]}
            rows={(history.data?.items ?? []).map((run) => {
              const shas =
                run.commitsIncluded.length > 1
                  ? run.commitsIncluded.map((c) => c.shortSha)
                  : [run.commitSha.slice(0, 7)];
              return (
                <IndexTableRow key={run.id}>
                  <IndexTableCell>
                    <Stack gap="none">
                      <Text type="strong">
                        {shas.length > 3 ? `${shas[0]} … ${shas[shas.length - 1]} (${shas.length})` : shas.join(', ')}
                      </Text>
                      <Text color="subdued">{firstLine(run.commitMessage)}</Text>
                      {run.errorDetails && <Text tone="critical">{run.errorDetails.message}</Text>}
                    </Stack>
                  </IndexTableCell>
                  <IndexTableCell>
                    {`${run.repository} · ${run.branch ?? '—'} → ${run.themeName}${run.themeRole === 'MAIN' ? ' (live)' : ''}`}
                  </IndexTableCell>
                  <IndexTableCell>{syncTypeLabel(run.strategy)}</IndexTableCell>
                  <IndexTableCell>
                    {run.restoredAt ? (
                      <Badge tone="info" icon="undo">
                        {run.status === 'succeeded' ? 'Undone' : 'Restored'}
                      </Badge>
                    ) : (
                      <Badge tone={SYNC_STATUS_BADGE[run.status].tone}>{SYNC_STATUS_BADGE[run.status].label}</Badge>
                    )}
                  </IndexTableCell>
                  <IndexTableCell>{formatDate(run.startedAt ?? run.initiatedAt)}</IndexTableCell>
                  <IndexTableCell>{formatDate(run.completedAt)}</IndexTableCell>
                  <IndexTableCell>
                    <ViewSyncButton run={run} onOpen={() => onOpen(run.id)} />
                  </IndexTableCell>
                </IndexTableRow>
              );
            })}
          />
        </Section>
      )}
    </AppLayout>
  );
}

export default function SyncHistory() {
  const [params, setParams] = useSearchParams();
  const id = params.get('id');
  return id ? (
    <SyncDetail
      id={id}
      onOpen={(syncId) =>
        setParams((prev) => {
          prev.set('id', syncId);
          return prev;
        })
      }
      onBack={() =>
        setParams((prev) => {
          prev.delete('id');
          return prev;
        })
      }
    />
  ) : (
    <SyncList
      onOpen={(syncId) =>
        setParams((prev) => {
          prev.set('id', syncId);
          return prev;
        })
      }
    />
  );
}

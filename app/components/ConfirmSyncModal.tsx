import { useEffect, useMemo, useState } from 'react';
import type { DirectEdit, FieldEvent, SyncPlanOperation, SyncPreview } from '../lib/types';
import { syncTypeLabel, type Tone } from '../lib/format';
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  Grid,
  IndexTable,
  IndexTableCell,
  IndexTableRow,
  Modal,
  Paragraph,
  Stack,
  Text,
  TextField,
} from './ui';

interface Props {
  open: boolean;
  preview: SyncPreview | null;
  submitting: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (confirmation: {
    confirmLiveTheme?: boolean;
    confirmThemeName?: string;
    acceptDirectEdits?: boolean;
    reapplyUndone?: boolean;
  }) => void;
}

const firstLine = (message: string | null | undefined) => (message ?? '').split('\n')[0] ?? '';

/** "from 50924bd, f6ca831" — the included commits that changed the file. */
const fromCommits = (op: SyncPlanOperation) =>
  op.commits && op.commits.length > 0 ? `from ${op.commits.join(', ')}` : '';

const STRATEGY_LABEL: Record<SyncPreview['strategy'], string> = {
  since_last_sync: 'from the last sync to the selected commit',
  commit_changes: 'only the selected commit',
  full_snapshot: 'full snapshot',
  selected_commits: 'the selected commits',
};

/** Skipped because of an ignore pattern in Settings (shared prefix with the planner's skip reason). */
const isIgnoredOp = (op: SyncPlanOperation) =>
  op.action === 'skip' && !!op.skipReason?.startsWith('Matches ignore pattern');

function actionBadge(op: SyncPlanOperation): { label: string; tone: Tone } {
  if (isIgnoredOp(op)) return { label: 'Ignored', tone: 'neutral' };
  if (op.action === 'skip') return { label: 'Skip', tone: 'neutral' };
  if (op.action === 'delete') return { label: 'Delete', tone: 'critical' };
  return op.existsInTheme ? { label: 'Update', tone: 'caution' } : { label: 'Create', tone: 'success' };
}

const MODAL_ID = 'confirm-sync-modal';

/** "was edited on 3 Dec 2026, 10:00" / "was added in Shopify" / "was deleted in Shopify". */
export function directEditText(edit: DirectEdit): string {
  const when = edit.updatedAt ? ` on ${new Date(edit.updatedAt).toLocaleString()}` : '';
  if (edit.kind === 'deleted') return 'was deleted in Shopify';
  if (edit.kind === 'added') return `was added in Shopify${when}`;
  return edit.updatedAt ? `was edited${when}` : 'was changed in Shopify';
}

/**
 * Modal showing the previewed plan. Nothing is written until the user
 * confirms. For the live theme the user must tick a checkbox AND type the
 * theme's exact name; the server enforces the same rule.
 */
export function ConfirmSyncModal({ open, preview, submitting, error, onClose, onConfirm }: Props) {
  const [ack, setAck] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [showSkipped, setShowSkipped] = useState(false);
  const [acceptEdits, setAcceptEdits] = useState(false);
  const [replaceAck, setReplaceAck] = useState(false);
  const [reapplyAck, setReapplyAck] = useState(false);

  useEffect(() => {
    if (!open) {
      setAck(false);
      setTypedName('');
      setAcceptEdits(false);
      setReplaceAck(false);
      setReapplyAck(false);
    }
  }, [open]);

  // Every file that changes, plus ignored files (never changed); other skipped files on request.
  const operations = useMemo(
    () => (preview?.operations ?? []).filter((op) => showSkipped || op.action !== 'skip' || isIgnoredOp(op)),
    [preview, showSkipped],
  );

  const live = preview?.requiresLiveConfirmation ?? false;
  const writes = preview ? preview.summary.creates + preview.summary.updates + preview.summary.deletes : 0;
  const liveConfirmed = !live || (ack && typedName === preview?.theme.name);
  const codeBlocked = preview?.checks.code.status === 'failed';
  const editsWarning = preview?.checks.directEdits.status === 'warning';
  // Commits whose earlier sync was undone (e.g. a change that broke something): applied again only on purpose.
  const undone = preview?.checks.undoneCommits ?? [];
  // Files the review could not compare: never reported as "no direct edits".
  const notChecked = preview?.checks.directEdits.notChecked?.count ?? 0;
  const notCheckedPaths = preview?.checks.directEdits.notChecked?.paths ?? [];
  const notCheckedList =
    notCheckedPaths.slice(0, 10).join(', ') + (notChecked > 10 ? ` and ${notChecked - 10} more` : '');
  // Nothing to write (e.g. only ignored files changed): confirming just records the commit as the theme's
  // commit, so it stops showing as waiting. Not for re-applying an older commit, which would move it back.
  const markOnly = !!preview && writes === 0 && preview.strategy !== 'commit_changes';
  // A full sync into a theme the app never synced replaces its existing code (e.g. a theme set up by hand
  // or from another source): say so plainly and ask for an explicit OK.
  const replacesUnsynced =
    !!preview && preview.strategy === 'full_snapshot' && !preview.base && preview.summary.updates > 0;
  const canConfirm =
    !!preview &&
    (writes > 0 || markOnly) &&
    liveConfirmed &&
    !codeBlocked &&
    (!editsWarning || acceptEdits) &&
    (!replacesUnsynced || replaceAck) &&
    (undone.length === 0 || reapplyAck) &&
    !submitting;

  return (
    <Modal id={MODAL_ID} open={open} size="large" heading="Review before updating" onHide={onClose}>
      {preview && (
        <Stack gap="base">
          {error && (
            <Banner tone="critical" heading="Sync could not start">
              <Paragraph>{error}</Paragraph>
            </Banner>
          )}
          {live && (
            <Banner tone="warning" heading="This is your live theme">
              <Paragraph>
                Customers will see these changes immediately. Consider syncing to an unpublished copy first.
              </Paragraph>
            </Banner>
          )}
          <Grid gridTemplateColumns="9rem 1fr" gap="small-200">
            <Text color="subdued">Repository</Text>
            <Text>{`${preview.repository} · ${preview.branch ?? '—'}`}</Text>
            <Text color="subdued">Theme</Text>
            <Text>
              <Text type="strong">{preview.theme.name}</Text>
              {` · ID ${preview.theme.numericId}${preview.theme.isLive ? ' · live' : ''}`}
            </Text>
            <Text color="subdued">Sync type</Text>
            <Text>{syncTypeLabel(preview.strategy)}</Text>
            <Text color="subdued">Current</Text>
            <Text>
              {preview.base ? (
                <>
                  <Text type="strong">{preview.base.shortSha}</Text> {firstLine(preview.base.message)}
                </>
              ) : (
                'No last synced commit on this branch'
              )}
            </Text>
            <Text color="subdued">Updating to</Text>
            <Text>
              <Text type="strong">{preview.commit.sha.slice(0, 7)}</Text> {firstLine(preview.commit.message)}
            </Text>
          </Grid>

          <Stack gap="small-300">
            <Text type="strong">{`Updates included (${preview.commitsIncluded.length})`}</Text>
            {preview.commitsIncluded.map((c) => (
              <Text key={c.sha}>
                <Text type="strong">{c.shortSha}</Text> {firstLine(c.message)}
              </Text>
            ))}
          </Stack>

          {codeBlocked ? (
            <Banner tone="critical" heading="Code errors found — ask your developer to fix them">
              {preview.checks.code.issues.map((issue) => (
                <Paragraph key={`${issue.path}:${issue.line}:${issue.message}`}>
                  {`${issue.path}${issue.line ? ` line ${issue.line}` : ''}: ${issue.message}`}
                </Paragraph>
              ))}
            </Banner>
          ) : null}
          {undone.length > 0 && (
            <Banner tone="warning" heading="This applies changes that were undone">
              {undone.map((u) => (
                <Paragraph key={u.sha}>{`${u.shortSha} ${u.message} — undone on ${new Date(u.undoneAt).toLocaleString()}.`}</Paragraph>
              ))}
              <Paragraph>
                {preview.strategy === 'full_snapshot'
                  ? 'A full sync applies the whole branch, so these changes come back unless they were removed from GitHub. If they were undone because they caused a problem, cancel and ask your developer to revert them in GitHub first.'
                  : 'If they were undone because they caused a problem, cancel and ask your developer to revert them in GitHub first.'}
              </Paragraph>
              <Checkbox
                label="I know this was undone and want to apply it again"
                checked={reapplyAck}
                onChange={(event: FieldEvent) => setReapplyAck(event.currentTarget.checked)}
              />
            </Banner>
          )}
          {editsWarning && (
            <Banner
              tone="warning"
              heading={
                preview.checks.directEdits.files.length > 0
                  ? 'Files were edited directly in Shopify'
                  : 'Some files could not be checked for edits made in Shopify'
              }
            >
              {preview.checks.directEdits.files.map((f) => (
                <Paragraph key={f.path}>{`${f.path} ${directEditText(f)}.`}</Paragraph>
              ))}
              {notChecked > 0 && (
                <Paragraph>
                  {`${notChecked} file(s) could not be compared with their last synced version, so edits made in Shopify (for example an accessibility fix) may be replaced: ${notCheckedList}.`}
                </Paragraph>
              )}
              <Checkbox
                label="Replace these files with the repository version"
                checked={acceptEdits}
                onChange={(event: FieldEvent) => setAcceptEdits(event.currentTarget.checked)}
              />
            </Banner>
          )}
          {!codeBlocked && !editsWarning && (
            <Banner tone="success">
              <Paragraph>
                {`Checks passed — no problems found (code checked in ${preview.checks.code.filesChecked} file(s)${
                  preview.checks.directEdits.status === 'skipped' ? '' : ', no direct edits in Shopify'
                }).`}
              </Paragraph>
            </Banner>
          )}

          <Text type="strong">
            {preview.strategy === 'full_snapshot'
              ? `Up to ${writes} file(s) affected: ${preview.summary.creates} to create · up to ${preview.summary.updates} to update · ${preview.summary.deletes} to delete · ${preview.summary.skipped} skipped · ${preview.summary.ignored} ignored. Files that turn out identical in the theme are skipped while updating, so fewer usually change.`
              : `${writes} file(s) affected: ${preview.summary.creates} to create · ${preview.summary.updates} to update · ${preview.summary.deletes} to delete · ${preview.summary.skipped} skipped · ${preview.summary.ignored} ignored`}
          </Text>
          {preview.conflicts.length > 0 && (
            <Banner
              tone="warning"
              heading={`${preview.conflicts.length} file(s) overlap with commits that are not selected`}
            >
              {preview.conflicts.slice(0, 20).map((c) => (
                <Paragraph key={c}>{c}</Paragraph>
              ))}
              {preview.conflicts.length > 20 && <Paragraph>{`and ${preview.conflicts.length - 20} more`}</Paragraph>}
            </Banner>
          )}

          {preview.warnings
            .filter((w) => !w.startsWith('This is the LIVE theme'))
            .map((warning) => (
              <Banner key={warning} tone="info">
                <Paragraph>{warning}</Paragraph>
              </Banner>
            ))}

          <Stack direction="inline" gap="small-200">
            <Badge tone="success">{`${preview.summary.creates} create`}</Badge>
            <Badge tone="caution">{`${preview.summary.updates} update`}</Badge>
            <Badge tone="critical">{`${preview.summary.deletes} delete`}</Badge>
            <Badge tone="neutral">{`${preview.summary.skipped} skipped`}</Badge>
          </Stack>

          <Paragraph color="subdued">
            Repository <Text type="strong">{preview.repository}</Text> at commit{' '}
            <Text type="strong">{preview.commit.sha}</Text> · push {STRATEGY_LABEL[preview.strategy]} · preview valid
            until {new Date(preview.expiresAt).toLocaleTimeString()}
          </Paragraph>

          {replacesUnsynced && preview && (
            <Banner tone="critical" heading={`This replaces existing code in ${preview.theme.name}`}>
              <Stack gap="small-200">
                <Paragraph>
                  {`${preview.theme.name} has never been synced by this app, so its current code did not come from ${preview.branch ?? 'this branch'}. Up to ${preview.summary.updates} existing file(s) will be replaced with the repository's version, and changes made to them in Shopify are lost. Each file is backed up first, and the sync can be undone for 30 days.`}
                </Paragraph>
                <Checkbox
                  label={`Replace the existing code in ${preview.theme.name}`}
                  checked={replaceAck}
                  onChange={(event: FieldEvent) => setReplaceAck(event.currentTarget.checked)}
                />
              </Stack>
            </Banner>
          )}

          {writes === 0 && (
            <Banner tone="info" heading="Nothing to apply">
              <Paragraph>
                {markOnly
                  ? `No theme file needs to change (for example, only ignored files changed). Mark ${preview.theme.name} as up to date to record it on ${preview.commit.sha.slice(0, 7)}; no theme file is written except its sync record.`
                  : 'No file in this commit maps to a writable theme file with the current settings.'}
              </Paragraph>
            </Banner>
          )}

          <Stack gap="small-200">
            <Stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
              <Text type="strong">{`Files (${operations.length})`}</Text>
              <Checkbox
                label="Show skipped files"
                checked={showSkipped}
                onChange={(event: FieldEvent) => setShowSkipped(event.currentTarget.checked)}
              />
            </Stack>

            <IndexTable
              variant="auto"
              columns={[
                { title: 'Action', listSlot: 'kicker' },
                { title: 'Theme file', listSlot: 'primary' },
                { title: 'Details', listSlot: 'secondary' },
              ]}
              rows={operations.map((op) => {
                const badge = actionBadge(op);
                return (
                  <IndexTableRow key={op.path}>
                    <IndexTableCell>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                    </IndexTableCell>
                    <IndexTableCell>{op.path}</IndexTableCell>
                    <IndexTableCell>
                      <Text color="subdued">
                        {op.skipReason ?? (op.previousPath ? `renamed from ${op.previousPath}` : op.changeType)}
                        {fromCommits(op) ? ` · ${fromCommits(op)}` : ''}
                      </Text>
                    </IndexTableCell>
                  </IndexTableRow>
                );
              })}
            />
          </Stack>

          {live && (
            <Stack gap="small-200">
              <Checkbox
                label="I understand this modifies the live storefront theme"
                checked={ack}
                onChange={(event: FieldEvent) => setAck(event.currentTarget.checked)}
              />
              <TextField
                label={`Type the theme name "${preview.theme.name}" to confirm`}
                value={typedName}
                autocomplete="off"
                disabled={!ack}
                onInput={(event: FieldEvent) => setTypedName(event.currentTarget.value)}
              />
            </Stack>
          )}
        </Stack>
      )}

      <Button
        slot="primary-action"
        variant="primary"
        tone={live || (preview?.summary.deletes ?? 0) > 0 ? 'critical' : 'auto'}
        disabled={!canConfirm}
        loading={submitting}
        onClick={() =>
          onConfirm({
            ...(live ? { confirmLiveTheme: true, confirmThemeName: typedName } : {}),
            ...(editsWarning ? { acceptDirectEdits: acceptEdits } : {}),
            ...(undone.length > 0 ? { reapplyUndone: reapplyAck } : {}),
          })
        }
      >
        {markOnly ? 'Mark as up to date' : live ? 'Confirm & Sync live theme' : 'Confirm & Sync'}
      </Button>
      <Button slot="secondary-actions" disabled={submitting} onClick={onClose}>
        Cancel
      </Button>
    </Modal>
  );
}

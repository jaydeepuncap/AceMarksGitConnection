import { useState } from 'react';
import { isPatrolPreviewTheme } from '../../shared/theme-paths';
import { api } from '../lib/api-client';
import { showToast } from '../lib/app-bridge';
import { useMutation } from '../lib/hooks';
import type { FieldEvent, ShopifyTheme, SyncPreview, ThemeMapping } from '../lib/types';
import { ErrorBanner } from './ErrorBanner';
import { Banner, Button, Checkbox, List, Modal, Option, Paragraph, Select, Stack } from './ui';
import { ConfirmModal } from './Common/ConfirmModal';

const NONE = '__none__';

export const themeLabel = (t: ShopifyTheme) => `${t.name}${t.isLive ? ' (live — customers see every sync)' : ''}`;

/**
 * Shown when the live theme is chosen for a mapping: every sync from the branch then changes the
 * storefront, so the merchant must confirm (the server requires it too).
 */
export function LiveThemeWarning({
  theme,
  branch,
  checked,
  onChange,
}: {
  theme: ShopifyTheme;
  branch: string | null;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Banner tone="critical" heading={`${theme.name} is your live theme`}>
      <Stack gap="small-200">
        <Paragraph>
          {`Every sync from ${branch ?? 'this branch'} will change what customers see right away. The safer setup is to map a copy of your live theme, check it, and publish it in Shopify when you are happy.`}
        </Paragraph>
        <Checkbox
          label="I understand that syncs to this theme change my storefront"
          checked={checked}
          onChange={(event: FieldEvent) => onChange(event.currentTarget.checked)}
        />
      </Stack>
    </Banner>
  );
}

/** Themes a mapping may move to: every other theme, disabled when it cannot be used. */
export function themeOptionsFor(mapping: ThemeMapping | null, themes: ShopifyTheme[], mappings: ThemeMapping[]) {
  return themes
    .filter((t) => t.id !== mapping?.themeId)
    .map((t) => {
      const other = mappings.find((m) => m.themeId === t.id && m.id !== mapping?.id);
      const disabledReason = !t.writable
        ? 'cannot be synced'
        : isPatrolPreviewTheme(t.name)
          ? "can't be linked: Patrol preview"
          : other
            ? `mapped to ${other.branch}`
            : null;
      return { theme: t, disabledReason };
    });
}

/** Full sync of a mapping: the branch's newest commit, read directly from GitHub. */
export function FullSyncControls({
  mapping,
  disabled,
  onPreview,
}: {
  mapping: ThemeMapping;
  disabled?: boolean;
  onPreview: (preview: SyncPreview) => void;
}) {
  const [allowDeletes, setAllowDeletes] = useState(false);
  const preview = useMutation(async () => {
    const head = await api.github.branch(mapping.branch, mapping.repository);
    return api.sync.preview({
      repository: mapping.repository,
      branch: mapping.branch,
      commitSha: head.commitSha,
      themeId: mapping.themeId,
      strategy: 'full_snapshot',
      allowDeletes,
    });
  });
  const run = async () => {
    const result = await preview.run();
    if (result) onPreview(result);
  };
  return (
    <Stack gap="base">
      <Paragraph>{`Makes ${mapping.themeName} match the newest commit on ${mapping.branch}.`}</Paragraph>
      <List
        items={[
          'Use it for the first sync, or to start over. Afterwards, sync only new commits.',
          'Every theme file in the repository is compared with the theme; you review the changes first.',
          'Ignored files are never touched; files identical in the theme are not rewritten.',
        ]}
      />
      <Checkbox
        label="Delete theme files that are not in the repository"
        details="Off by default. The review lists every file that would be deleted; protected and ignored files never are."
        checked={allowDeletes}
        onChange={(event: FieldEvent) => setAllowDeletes(event.currentTarget.checked)}
      />
      <ErrorBanner error={preview.error} heading="Full sync could not be prepared" onDismiss={preview.clearError} />
      <Stack direction="inline">
        <Button variant="secondary" disabled={disabled} loading={preview.pending} onClick={run}>
          Review full sync
        </Button>
      </Stack>
    </Stack>
  );
}

/**
 * Dialogs for the mapping page's top actions: "Change theme" (pick a free
 * theme, then confirm) and "Remove mapping" (confirm). Nothing in any theme
 * changes; the sync history is kept.
 */
export function MappingActionDialogs({
  mapping,
  themeOptions,
  action,
  onClose,
  onChanged,
  onRemoved,
}: {
  mapping: ThemeMapping;
  themeOptions: { theme: ShopifyTheme; disabledReason: string | null }[];
  action: 'change' | 'remove' | null;
  onClose: () => void;
  onChanged: (mapping: ThemeMapping) => void;
  onRemoved: () => void;
}) {
  const [newThemeId, setNewThemeId] = useState('');
  const [liveAck, setLiveAck] = useState(false);
  const update = useMutation((themeId: string) =>
    api.mappings.update(mapping.id, { themeId, confirm: true, ...(liveAck ? { confirmLive: true } : {}) }),
  );
  const remove = useMutation(() => api.mappings.remove(mapping.id));
  const newTheme = themeOptions.find((o) => o.theme.id === newThemeId)?.theme;
  const free = themeOptions.filter((o) => !o.disabledReason).length;

  const close = () => {
    setNewThemeId('');
    setLiveAck(false);
    update.clearError();
    remove.clearError();
    onClose();
  };
  const doChange = async () => {
    const changed = await update.run(newThemeId);
    if (changed) {
      showToast(`${changed.branch} now syncs to ${changed.themeName}`);
      setNewThemeId('');
      onChanged(changed);
    }
  };
  const doRemove = async () => {
    const removed = await remove.run();
    if (removed) {
      showToast(`${removed.branch} is no longer mapped`);
      onRemoved();
    }
  };

  return (
    <>
      <Modal
        id={`change-theme-${mapping.id}`}
        open={action === 'change'}
        heading={`Sync ${mapping.branch} to another theme`}
        size="small"
        onHide={close}
      >
        <Stack gap="base">
          <Paragraph>
            {`${mapping.branch} will sync to the new theme instead of ${mapping.themeName}. Nothing in either theme changes now, and ${mapping.themeName} keeps its sync history.`}
          </Paragraph>
          <Select
            label="New theme"
            value={newThemeId || NONE}
            details={
              free === 0 ? 'Every other theme is already mapped or cannot be synced.' : `${free} theme(s) available`
            }
            onChange={(event: Event) => {
              const value = (event.currentTarget as HTMLSelectElement).value;
              setNewThemeId(value === NONE ? '' : value);
            }}
          >
            <Option value={NONE}>Select a theme</Option>
            {themeOptions.map(({ theme: t, disabledReason }) => (
              <Option key={t.id} value={t.id} disabled={!!disabledReason}>
                {`${themeLabel(t)}${disabledReason ? ` — ${disabledReason}` : ''}`}
              </Option>
            ))}
          </Select>
          {newTheme?.isLive && (
            <LiveThemeWarning theme={newTheme} branch={mapping.branch} checked={liveAck} onChange={setLiveAck} />
          )}
          <ErrorBanner error={update.error} heading="Theme not changed" onDismiss={update.clearError} />
        </Stack>
        <Button
          slot="primary-action"
          variant="primary"
          disabled={!newThemeId || (!!newTheme?.isLive && !liveAck)}
          loading={update.pending}
          onClick={doChange}
        >
          {newTheme ? `Sync to ${newTheme.name}` : 'Change theme'}
        </Button>
        <Button slot="secondary-actions" onClick={close} disabled={update.pending}>
          Cancel
        </Button>
      </Modal>
      <ConfirmModal
        open={action === 'remove'}
        heading={`Remove ${mapping.branch} → ${mapping.themeName}?`}
        message={
          remove.error
            ? `${remove.error.message}`
            : `${mapping.branch} will no longer sync to ${mapping.themeName}. Nothing in the theme changes. Its sync history and last synced commit are kept, so mapping it again later continues where it left off.`
        }
        confirmLabel="Remove mapping"
        destructive
        loading={remove.pending}
        onClose={close}
        onConfirm={doRemove}
      />
    </>
  );
}

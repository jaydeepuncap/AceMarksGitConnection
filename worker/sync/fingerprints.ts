/**
 * Fingerprint record: Shopify's checksum (checksumMd5) of every file of a theme
 * right after Theme Sync last wrote, deleted or confirmed it.
 *
 * Shopify reports a checksum for every theme file (OnlineStoreThemeFile.checksumMd5,
 * https://shopify.dev/docs/api/admin-graphql/latest/objects/OnlineStoreThemeFile)
 * but sends no webhook when theme files change, and does not say who changed a
 * file. Comparing the theme with this record therefore finds every file changed
 * in Shopify since Theme Sync last touched it (theme code editor, theme editor,
 * another app such as an accessibility tool), for any file and any sync type,
 * with no GitHub downloads.
 *
 * Rules that keep it safe:
 * - Only files Theme Sync itself wrote, deleted or found identical are updated
 *   in the record. Other files keep their recorded checksum, so an edit made in
 *   Shopify to another file is never "forgiven" by an unrelated sync.
 * - A new record (first sync, or a theme that has none yet) marks files
 *   changed in Shopify after the theme's last sync as changed (an empty
 *   checksum), so they keep showing as edited.
 * - If the record cannot be updated, it is dropped: the app then falls back to
 *   comparing with GitHub (and warns about files it cannot compare), and the
 *   next sync starts a new record. A failure can cause extra warnings, never a
 *   missed edit.
 */
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { syncHistory, themeFileFingerprints } from '../../drizzle/schema';
import type { DirectEdit } from '../../shared/api-types';
import { THEME_SYNC_MARKER_PATH } from '../../shared/theme-paths';
import type { Database } from '../lib/database';
import type { Logger } from '../lib/logger';
import { getThemeFilesMetadata, listAllThemeFiles, type ShopifyGraphqlClient, type ThemeFileInfo } from '../lib/shopify-graphql';

/** Recorded for a file already changed in Shopify when the record was started. */
export const CHANGED_BEFORE_RECORD = '';

export interface FingerprintRecord {
  /** Theme path → Shopify checksum. */
  files: Record<string, string>;
  /** When the record was started; edits made before it cannot be known. */
  watchingSince: Date;
  updatedAt: Date;
}

export async function getFingerprints(db: Database, shopId: string, themeId: string): Promise<FingerprintRecord | null> {
  const [row] = await db
    .select()
    .from(themeFileFingerprints)
    .where(and(eq(themeFileFingerprints.shopId, shopId), eq(themeFileFingerprints.themeId, themeId)))
    .limit(1);
  if (!row || typeof row.files !== 'object' || row.files === null) return null;
  return { files: row.files, watchingSince: row.watchingSince, updatedAt: row.updatedAt };
}

async function saveFingerprints(db: Database, shopId: string, themeId: string, files: Record<string, string>, watchingSince: Date) {
  await db
    .insert(themeFileFingerprints)
    .values({ shopId, themeId, files, watchingSince })
    .onConflictDoUpdate({
      target: [themeFileFingerprints.shopId, themeFileFingerprints.themeId],
      set: { files, updatedAt: new Date() },
    });
}

export async function dropFingerprints(db: Database, shopId: string, themeId: string): Promise<void> {
  await db
    .delete(themeFileFingerprints)
    .where(and(eq(themeFileFingerprints.shopId, shopId), eq(themeFileFingerprints.themeId, themeId)));
}

/**
 * Files changed in Shopify since Theme Sync last touched them, among `paths`.
 * `current` holds the theme's files as they are now (metadata only); a path
 * missing from it is not in the theme.
 */
export function compareWithRecord(
  record: Record<string, string>,
  current: Map<string, ThemeFileInfo>,
  paths: Iterable<string>,
): { changes: DirectEdit[]; notChecked: string[] } {
  const changes: DirectEdit[] = [];
  const notChecked: string[] = [];
  for (const path of new Set(paths)) {
    if (path === THEME_SYNC_MARKER_PATH) continue;
    const now = current.get(path);
    const recorded = record[path];
    if (now) {
      if (!now.checksumMd5) notChecked.push(path);
      else if (recorded === undefined) changes.push({ path, updatedAt: now.updatedAt, kind: 'added' });
      else if (recorded !== now.checksumMd5) changes.push({ path, updatedAt: now.updatedAt, kind: 'edited' });
    } else if (recorded !== undefined) {
      changes.push({ path, updatedAt: null, kind: 'deleted' });
    }
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));
  notChecked.sort();
  return { changes, notChecked };
}

/** When Theme Sync last changed the theme (a completed sync or an undo), apart from `exceptSyncId`. */
async function lastWriteTime(db: Database, shopId: string, themeId: string, exceptSyncId?: string): Promise<Date | null> {
  const rows = await db
    .select({ id: syncHistory.id, completedAt: syncHistory.completedAt, options: syncHistory.options })
    .from(syncHistory)
    .where(
      and(
        eq(syncHistory.shopId, shopId),
        eq(syncHistory.themeId, themeId),
        inArray(syncHistory.status, ['succeeded', 'partially_failed']),
        isNotNull(syncHistory.completedAt),
      ),
    )
    .orderBy(desc(syncHistory.completedAt))
    .limit(20);
  let latest: number | null = null;
  for (const row of rows) {
    if (row.id === exceptSyncId) continue;
    const restoredAt = (row.options as { restoredAt?: unknown } | null)?.restoredAt;
    for (const t of [row.completedAt?.getTime(), typeof restoredAt === 'string' ? Date.parse(restoredAt) : undefined]) {
      if (typeof t === 'number' && Number.isFinite(t) && (latest === null || t > latest)) latest = t;
    }
  }
  return latest === null ? null : new Date(latest);
}

/**
 * Starts a record from the theme as it is now. Files changed after Theme Sync last changed the theme
 * (Shopify's `updatedAt`) are marked as changed, unless listed in `touched`, so they keep showing as edited.
 * A theme Theme Sync never changed is recorded as it is.
 */
export async function startFingerprints(
  deps: { db: Database; admin: ShopifyGraphqlClient },
  input: { shopId: string; themeId: string; touched?: Set<string>; exceptSyncId?: string; listing?: ThemeFileInfo[] },
): Promise<FingerprintRecord> {
  const listing = input.listing ?? (await listAllThemeFiles(deps.admin, input.themeId));
  const since = await lastWriteTime(deps.db, input.shopId, input.themeId, input.exceptSyncId);
  const files: Record<string, string> = {};
  for (const file of listing) {
    if (file.filename === THEME_SYNC_MARKER_PATH || !file.checksumMd5) continue;
    const changedLater = !!since && !!file.updatedAt && Date.parse(file.updatedAt) > since.getTime();
    // A file changed after the last sync is recorded with an empty checksum: it then shows as edited in
    // Shopify (it can never match), until Theme Sync next writes or confirms it.
    files[file.filename] = input.touched?.has(file.filename) || !changedLater ? file.checksumMd5 : CHANGED_BEFORE_RECORD;
  }
  const watchingSince = new Date();
  await saveFingerprints(deps.db, input.shopId, input.themeId, files, watchingSince);
  return { files, watchingSince, updatedAt: watchingSince };
}

/**
 * After Theme Sync wrote, deleted or confirmed `paths` (a sync or an undo): records Shopify's checksum
 * of those files as they are now; other files keep their recorded checksum. Never throws: when the
 * record cannot be updated it is dropped (see the file comment).
 */
export async function recordTouchedFiles(
  deps: { db: Database; admin: ShopifyGraphqlClient; logger: Logger },
  input: { shopId: string; themeId: string; paths: string[]; syncId?: string },
): Promise<void> {
  const { db, admin, logger } = deps;
  try {
    const record = await getFingerprints(db, input.shopId, input.themeId);
    if (!record) {
      await startFingerprints(deps, { shopId: input.shopId, themeId: input.themeId, touched: new Set(input.paths), exceptSyncId: input.syncId });
      return;
    }
    const paths = input.paths.filter((p) => p !== THEME_SYNC_MARKER_PATH);
    if (paths.length === 0) return;
    const current = await getThemeFilesMetadata(admin, input.themeId, paths);
    const files = { ...record.files };
    for (const path of paths) {
      const checksum = current.get(path)?.checksumMd5;
      if (checksum) files[path] = checksum;
      else delete files[path];
    }
    await saveFingerprints(db, input.shopId, input.themeId, files, record.watchingSince);
  } catch (err) {
    logger.warn('fingerprints.update_failed', { themeId: input.themeId, error: err instanceof Error ? err.message : String(err) });
    try {
      await dropFingerprints(db, input.shopId, input.themeId);
    } catch (dropErr) {
      logger.error('fingerprints.drop_failed', { themeId: input.themeId, error: dropErr instanceof Error ? dropErr.message : String(dropErr) });
    }
  }
}

/**
 * Last-moment check while a confirmed sync writes: whether `path` was changed in Shopify after the review
 * (it no longer matches the record) and was not approved for replacing in the review (`accepted`).
 * `now` is the file as it is now (undefined: not in the theme). A file Shopify gives no checksum for was
 * already reported as "not checked" in the review, which needed the same approval.
 */
export function changedAfterReview(
  record: Record<string, string>,
  accepted: Set<string>,
  path: string,
  now: ThemeFileInfo | undefined,
): boolean {
  if (path === THEME_SYNC_MARKER_PATH || accepted.has(path)) return false;
  const recorded = record[path];
  if (!now) return recorded !== undefined; // deleted in Shopify
  if (!now.checksumMd5) return false;
  return recorded === undefined || recorded !== now.checksumMd5; // added or edited in Shopify
}

/** Files approved for replacing in a confirmed review (the "Replace" OK). */
export function acceptedInReview(options: unknown): Set<string> {
  const o = (options ?? {}) as {
    acceptedDirectEdits?: boolean;
    checks?: { directEdits?: { files?: { path: string }[]; notChecked?: { paths?: string[] } } };
  };
  if (o.acceptedDirectEdits !== true) return new Set();
  const edits = o.checks?.directEdits;
  return new Set([...(edits?.files ?? []).map((f) => f.path), ...(edits?.notChecked?.paths ?? [])]);
}

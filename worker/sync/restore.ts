/**
 * "Restore backup" / "Undo this sync": puts the theme back exactly as it was
 * before an update (incomplete or completed). Every file the update touched was
 * saved to KV right before it changed (see backupFiles in the executor):
 *   - files that existed are written back with their previous content;
 *   - files the update created (backed up as "absent") are removed again.
 * Files that were never touched have no backup and are left alone.
 *
 * Undo never puts back only part of a sync: before the first file is written, it checks that every file
 * the sync changed has a backup, and refuses (changing nothing) when one is missing.
 */
import type { SyncHistoryRow } from '../../drizzle/schema';
import { listSyncOperations, type Database } from '../lib/database';
import type { Logger } from '../lib/logger';
import { ApiError } from '../lib/response';
import {
  THEME_WRITE_BATCH_LIMIT,
  deleteThemeFiles,
  upsertThemeFiles,
  waitForJob,
  type ShopifyGraphqlClient,
  type ThemeFileBody,
} from '../lib/shopify-graphql';
import { backupKey, readBackup } from './executor';

/** Missing backups looked up one by one after the key listing (KV listings can lag new keys by up to 60 s). */
const MAX_DIRECT_BACKUP_CHECKS = 20;

/**
 * Files the sync changed (status succeeded) that have no backup. Uses KV key listings (1000 keys per
 * request); a file not listed is read directly, as a listing can miss keys written in the last minute
 * (https://developers.cloudflare.com/kv/concepts/how-kv-works/#consistency).
 */
async function missingBackups(
  kv: KVNamespace,
  shop: { shopId: string; legacyShopId?: string | null },
  syncId: string,
  paths: string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const listed = new Set<string>();
  for (const owner of [shop.shopId, shop.legacyShopId].filter((id): id is string => !!id)) {
    const prefix = backupKey(owner, syncId, '');
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await kv.list({ prefix, cursor });
      for (const key of res.keys) listed.add(key.name.slice(prefix.length));
      if (res.list_complete || !('cursor' in res) || !res.cursor) break;
      cursor = res.cursor;
    }
  }
  const notListed = paths.filter((p) => !listed.has(p));
  // Too many to read one by one: report them all (the user can try again in a minute).
  if (notListed.length > MAX_DIRECT_BACKUP_CHECKS) return notListed;
  const missing: string[] = [];
  for (const path of notListed) if ((await readBackup(kv, shop, syncId, path)) === null) missing.push(path);
  return missing;
}

const MAX_RESTORE_PAYLOAD_BYTES = 4 * 1024 * 1024;

export interface RestoreResult {
  restored: number;
  removed: number;
  failed: { path: string; message: string }[];
  /** Index of the next file to restore (another step is needed), or null when every file was handled. */
  next: number | null;
  /** Files of the sync, restored or not (the step works through them in order). */
  total: number;
}

type Backup = { path: string; absent?: true; type?: ThemeFileBody['type']; value?: string };

/**
 * One step of a restore: the files from `start`, at most `maxFiles` of them (Cloudflare limits the
 * requests of one invocation; each file needs a backup read). Call again from `next` until it is null.
 */
export async function restoreBackup(
  deps: { db: Database; admin: ShopifyGraphqlClient; kv: KVNamespace; logger: Logger; legacyShopId?: string | null },
  run: SyncHistoryRow,
  step: { start: number; maxFiles: number } = { start: 0, maxFiles: Number.MAX_SAFE_INTEGER },
): Promise<RestoreResult> {
  const { db, admin, kv, logger } = deps;
  const ops = await listSyncOperations(db, run.shopId, run.id);
  const shopRef = { shopId: run.shopId, legacyShopId: deps.legacyShopId };
  if (step.start === 0) {
    const missing = await missingBackups(kv, shopRef, run.id, ops.filter((op) => op.status === 'succeeded').map((op) => op.path));
    if (missing.length > 0) {
      throw new ApiError(
        409,
        'BACKUP_INCOMPLETE',
        `The backup of ${missing.length} file(s) this sync changed was not found, so Undo would only put back part of it. Nothing was changed. If the sync finished in the last minute, try again in a minute; otherwise the backups have expired (they are kept for 30 days) — ask your developer to revert the commit in GitHub and sync again.`,
        { details: { files: missing.slice(0, 50), count: missing.length } },
      );
    }
  }
  const end = Math.min(ops.length, step.start + step.maxFiles);
  const writes: { filename: string; body: ThemeFileBody }[] = [];
  const removals: string[] = [];
  const missingNow: string[] = [];
  for (const op of ops.slice(step.start, end)) {
    const raw = await readBackup(kv, shopRef, run.id, op.path);
    if (raw === null) {
      // Files the sync did not change have no backup. A changed file's backup was checked at the start;
      // if it has gone since, say so instead of skipping the file silently.
      if (op.status === 'succeeded') missingNow.push(op.path);
      continue;
    }
    const backup = JSON.parse(raw) as Backup;
    if (backup.absent) removals.push(op.path);
    else if (backup.type && typeof backup.value === 'string') {
      writes.push({ filename: op.path, body: { type: backup.type, value: backup.value } });
    }
  }
  if (step.start === 0 && end >= ops.length && writes.length === 0 && removals.length === 0) {
    throw new ApiError(409, 'CONFLICT', 'There is no backup for this update (backups are kept for 30 days)');
  }

  const result: RestoreResult = {
    restored: 0,
    removed: 0,
    failed: [],
    next: end < ops.length ? end : null,
    total: ops.length,
  };
  for (const path of missingNow) result.failed.push({ path, message: 'The backup of this file was not found, so it was not put back' });

  // Upserts, bounded by file count and request size.
  let batch: typeof writes = [];
  let size = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const current = batch;
    batch = [];
    size = 0;
    try {
      const res = await upsertThemeFiles(admin, run.themeId, current);
      if (res.jobId && !res.jobDone && !(await waitForJob(admin, res.jobId))) {
        for (const f of current) result.failed.push({ path: f.filename, message: 'Shopify did not finish in time' });
        return;
      }
      result.restored += res.succeeded.length;
      for (const f of res.failed) result.failed.push({ path: f.filename, message: f.message });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const f of current) result.failed.push({ path: f.filename, message });
    }
  };
  for (const file of writes) {
    if (batch.length >= THEME_WRITE_BATCH_LIMIT || (batch.length > 0 && size + file.body.value.length > MAX_RESTORE_PAYLOAD_BYTES)) {
      await flush();
    }
    batch.push(file);
    size += file.body.value.length;
  }
  await flush();

  // Files this update created.
  for (let i = 0; i < removals.length; i += THEME_WRITE_BATCH_LIMIT) {
    const chunk = removals.slice(i, i + THEME_WRITE_BATCH_LIMIT);
    try {
      const res = await deleteThemeFiles(admin, run.themeId, chunk);
      result.removed += res.succeeded.length;
      for (const f of res.failed) result.failed.push({ path: f.filename, message: f.message });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const path of chunk) result.failed.push({ path, message });
    }
  }

  logger.info('sync.backup_restored', {
    syncId: run.id,
    restored: result.restored,
    removed: result.removed,
    failed: result.failed.length,
  });
  return result;
}

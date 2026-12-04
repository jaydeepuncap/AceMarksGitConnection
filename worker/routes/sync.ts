/**
 * Preview-first theme synchronization.
 *
 *   POST /api/sync/preview            plan only; persists the plan (status "previewed", 30 min TTL)
 *   POST /api/sync                    { syncId, confirm: true, confirmLiveTheme?, confirmThemeName? }
 *                                     executes exactly the previewed plan in the background (202)
 *   GET  /api/sync/history            ?page&perPage&status&includePreviews
 *   GET  /api/sync/history/:id        run + per-file operations
 *   GET  /api/sync/last               ?themeId&branch  the latest sync with a recorded result (or null)
 *   POST /api/sync/history/:id/retry  re-runs failed/pending operations (idempotent writes)
 *   POST /api/sync/history/:id/restore puts the theme back as it was before an incomplete update
 */
import { Hono, type Context } from 'hono';
import type { Paginated, SyncChecks, SyncPreview, SyncRun, SyncRunDetail } from '../../shared/api-types';
import type { SyncHistoryRow } from '../../drizzle/schema';
import type { AppEnv } from '../env';
import { adminClient, githubClient, resolveRepository } from '../lib/clients';
import {
  BACKUP_DAYS,
  claimRestore,
  commitMessageFromHistory,
  deleteLastSynced,
  findActiveSyncForTheme,
  getActiveMappingForTheme,
  getDb,
  getSettings,
  getSyncRun,
  latestCompletedRun,
  listLastSyncedForTheme,
  listSyncOperations,
  listSyncRuns,
  mergeRunOptions,
  newerThemeChange,
  recordFailedPreview,
  resetFailedOperations,
  saveLastSynced,
  toSyncOperationDto,
  toSyncRunDto,
  transitionSyncRun,
  type Database,
} from '../lib/database';
import { ApiError, ok } from '../lib/response';
import { getTheme, getThemeFilesMetadata } from '../lib/shopify-graphql';
import { isPatrolPreviewTheme, PATROL_PREVIEW_MESSAGE } from '../../shared/theme-paths';
import {
  confirmSyncSchema,
  historyQuerySchema,
  lastSyncQuerySchema,
  parseOrThrow,
  readJsonBody,
  retrySyncSchema,
  splitRepository,
  syncPreviewSchema,
  uuidSchema,
} from '../lib/validators';
import { rateLimit } from '../middleware/error-handler';
import { dispatchSync, STALE_RUN_MS } from '../sync/dispatch';
import { buildSyncPreview } from '../sync/planner';
import { restoreBackup } from '../sync/restore';
import { compareWithRecord, getFingerprints, recordTouchedFiles } from '../sync/fingerprints';
import { rewriteThemeSyncMarker } from '../sync/theme-state';
import { previewDownloadBudget, subrequestBudget } from '../lib/limits';

const syncLimiter = rateLimit({
  binding: 'SYNC_RATE_LIMITER',
  limit: 10,
  periodSeconds: 60,
  key: (c) => c.get('auth').shopDomain,
});

/**
 * Live-theme guard: the theme is re-read from Shopify now (it may have been
 * published since the preview). Modifying the live theme requires
 * confirmLiveTheme=true AND the exact theme name typed by the user.
 */
/**
 * A theme only receives syncs from the repository branch it is mapped to
 * (Theme mapping page). Checked when previewing and again before writing.
 */
async function assertMapped(db: Database, shopId: string, themeId: string, repository: string, branch: string | null) {
  const mapping = await getActiveMappingForTheme(db, shopId, themeId);
  if (!mapping) {
    throw new ApiError(
      409,
      'MAPPING_REQUIRED',
      `This theme is not mapped to a branch yet. Map ${branch ?? 'a branch'} to it on the Theme mapping page first.`,
    );
  }
  if (mapping.repository.toLowerCase() !== repository.toLowerCase() || mapping.branch !== branch) {
    throw new ApiError(
      409,
      'MAPPING_CONFLICT',
      `${mapping.themeName} is mapped to ${mapping.repository} · ${mapping.branch}, not ${repository} · ${branch ?? '(no branch)'}.`,
      { details: { mappingId: mapping.id, branch: mapping.branch } },
    );
  }
  return mapping;
}

async function assertWriteAllowed(
  c: Context<AppEnv>,
  run: SyncHistoryRow,
  confirmation: { confirmLiveTheme?: boolean; confirmThemeName?: string },
  opts: { revalidateSource?: boolean; undo?: boolean } = {},
): Promise<{ isLive: boolean }> {
  if (opts.revalidateSource) {
    // The mapping, repository access and branch are checked again right before writing.
    await assertMapped(getDb(c.env.DB), run.shopId, run.themeId, run.repository, run.branch);
    const { client } = await githubClient(c);
    const { owner, repo } = splitRepository(run.repository);
    await client.verifyRepositoryAccess(owner, repo);
    if (run.branch) await client.getBranch(owner, repo, run.branch);
  }
  const theme = await getTheme(await adminClient(c), run.themeId);
  if (!theme) throw new ApiError(404, 'NOT_FOUND', 'The target theme no longer exists in this store');
  if (!theme.writable) throw new ApiError(409, 'THEME_NOT_WRITABLE', `A ${theme.role} theme cannot be modified`);
  // Undo only puts back what Theme Sync itself changed, so it stays possible on a Patrol preview theme.
  if (!opts.undo && isPatrolPreviewTheme(theme.name)) {
    throw new ApiError(409, 'PATROL_PREVIEW_THEME', `${theme.name} ${PATROL_PREVIEW_MESSAGE}`);
  }
  if (theme.isLive) {
    if (confirmation.confirmLiveTheme !== true || confirmation.confirmThemeName !== theme.name) {
      throw new ApiError(
        422,
        'LIVE_THEME_CONFIRMATION_REQUIRED',
        `"${theme.name}" is your live theme. Confirm by setting confirmLiveTheme and typing the theme name exactly.`,
        { details: { themeName: theme.name } },
      );
    }
  }
  const active = await findActiveSyncForTheme(getDb(c.env.DB), run.shopId, run.themeId, run.id);
  if (active) {
    throw new ApiError(409, 'CONFLICT', 'Another sync is already running for this theme', {
      details: { syncId: active.id },
    });
  }
  return { isLive: theme.isLive };
}

export const syncRoutes = new Hono<AppEnv>()
  .post('/preview', syncLimiter, async (c) => {
    const { shop, userId } = c.get('auth');
    const body = parseOrThrow(syncPreviewSchema, await readJsonBody(c.req.raw, 512 * 1024));
    const db = getDb(c.env.DB);
    const settings = await getSettings(db, shop.id);
    const { client: github, connection } = await githubClient(c);
    const target = await resolveRepository(c, connection, body.repository);
    // The branch the theme is mapped to, unless the request names one (which must match).
    const mapped = await getActiveMappingForTheme(db, shop.id, body.themeId);
    const branch =
      body.branch ??
      mapped?.branch ??
      target.defaultBranch ??
      (await github.getRepository(target.owner, target.repo)).defaultBranch;
    await assertMapped(db, shop.id, body.themeId, target.fullName, branch);

    const strategy = body.strategy ?? settings.syncPreferences.strategy;
    const allowDeletes = body.allowDeletes ?? settings.syncPreferences.allowDeletes;
    const preview = await buildSyncPreview(
      { db, github, admin: await adminClient(c), kv: c.env.KV, logger: c.get('logger') },
      {
        shopId: shop.id,
        userId,
        owner: target.owner,
        repo: target.repo,
        branch,
        commitSha: body.commitSha,
        themeId: body.themeId,
        strategy,
        allowDeletes,
        preferences: settings.syncPreferences,
        includePaths: body.includePaths,
        commitShas: body.commitShas,
        downloadBudget: previewDownloadBudget(subrequestBudget(c.env)),
      },
    ).catch(async (err: unknown) => {
      // A server or upstream failure (not a rejected request such as "already synced") is kept in
      // Sync history so it can be found and run again.
      const apiErr = err instanceof ApiError ? err : null;
      if (!apiErr || apiErr.status >= 500) {
        await recordFailedPreview(db, shop.id, {
          repository: target.fullName,
          branch,
          commitSha: body.commitSha,
          themeId: body.themeId,
          themeName: mapped?.themeName ?? 'Theme',
          themeRole: 'UNKNOWN',
          strategy,
          initiatedBy: userId,
          allowDeletes,
          error: { code: apiErr?.code ?? 'INTERNAL_ERROR', message: apiErr?.message ?? 'The review could not be prepared' },
        }).catch((recordErr: unknown) => c.get('logger').warn('sync.preview_failure_not_recorded', { error: String(recordErr) }));
      }
      throw err;
    });
    return ok<SyncPreview>(c, preview, 'Preview generated. No changes were made to the theme.', 201);
  })
  .post('/', syncLimiter, async (c) => {
    const { shop, userId } = c.get('auth');
    const body = parseOrThrow(confirmSyncSchema, await readJsonBody(c.req.raw));
    const db = getDb(c.env.DB);

    const run = await getSyncRun(db, shop.id, body.syncId);
    if (!run) throw new ApiError(404, 'NOT_FOUND', 'Preview not found');
    if (run.status !== 'previewed') {
      throw new ApiError(409, 'CONFLICT', `This preview was already ${run.status}`, {
        details: { run: toSyncRunDto(run) },
      });
    }
    if (!run.previewExpiresAt || run.previewExpiresAt.getTime() < Date.now()) {
      await transitionSyncRun(db, shop.id, run.id, ['previewed'], 'expired');
      throw new ApiError(410, 'PREVIEW_EXPIRED', 'This preview expired. Generate a new preview.');
    }

    // Step 3 results: code errors block the sync; direct edits need an explicit "replace".
    const checks = (run.options as { checks?: SyncChecks } | null)?.checks;
    if (checks?.code.status === 'failed') {
      throw new ApiError(422, 'CODE_ERRORS', 'The code check found errors. Ask your developer to fix them and choose the new commit.', {
        details: { issues: checks.code.issues },
      });
    }
    if (checks?.directEdits.status === 'warning' && body.acceptDirectEdits !== true) {
      const notChecked = checks.directEdits.notChecked?.count ?? 0;
      throw new ApiError(
        422,
        'DIRECT_EDITS_FOUND',
        checks.directEdits.files.length > 0
          ? 'Some files were edited directly in Shopify since the last sync. Confirm that they may be replaced.'
          : `${notChecked} file(s) could not be checked for edits made in Shopify. Confirm that they may be replaced.`,
        { details: { files: checks.directEdits.files, notChecked: checks.directEdits.notChecked ?? null } },
      );
    }
    if ((checks?.undoneCommits?.length ?? 0) > 0 && body.reapplyUndone !== true) {
      const list = checks!.undoneCommits!.map((u) => u.shortSha).join(', ');
      throw new ApiError(
        422,
        'UNDONE_COMMITS_INCLUDED',
        `This sync applies ${list} again, which was undone on this theme. Confirm that it should be applied again.`,
        { details: { commits: checks!.undoneCommits } },
      );
    }

    const { isLive } = await assertWriteAllowed(c, run, body, { revalidateSource: true });

    // Atomic previewed → queued: a double-submit cannot start two runs.
    const queued = await transitionSyncRun(db, shop.id, run.id, ['previewed'], 'queued', {
      attempt: 1,
      options: {
        ...(run.options as object),
        confirmedLive: isLive,
        confirmedBy: userId,
        // The files listed in the review may be replaced; any other file changed in Shopify after the
        // review is left alone while writing (last-moment check in the executor).
        acceptedDirectEdits: body.acceptDirectEdits === true,
      },
    });
    if (!queued) throw new ApiError(409, 'CONFLICT', 'This preview was confirmed by another request');

    const mode = await dispatchSync(c.env, c.executionCtx, { syncId: run.id, shopId: shop.id }, c.get('logger'));
    c.get('logger').info('sync.confirmed', { syncId: run.id, mode, live: isLive });
    return ok<SyncRun>(c, toSyncRunDto(queued), 'Sync started', 202);
  })
  .get('/history', async (c) => {
    const query = parseOrThrow(historyQuerySchema, c.req.query());
    const { rows, hasNextPage } = await listSyncRuns(getDb(c.env.DB), c.get('auth').shop.id, query);
    return ok<Paginated<SyncRun>>(c, {
      items: rows.map(toSyncRunDto),
      page: query.page,
      perPage: query.perPage,
      hasNextPage,
    });
  })
  .get('/last', async (c) => {
    // Only a sync that produced a recorded result counts (never a queued or running job).
    const query = parseOrThrow(lastSyncQuerySchema, c.req.query());
    const run = await latestCompletedRun(getDb(c.env.DB), c.get('auth').shop.id, query.themeId, query.branch ?? null);
    return ok<SyncRun | null>(c, run ? toSyncRunDto(run) : null);
  })
  .get('/history/:id', async (c) => {
    const id = parseOrThrow(uuidSchema, c.req.param('id'));
    const { shop } = c.get('auth');
    const db = getDb(c.env.DB);
    const run = await getSyncRun(db, shop.id, id);
    if (!run) throw new ApiError(404, 'NOT_FOUND', 'Sync not found');

    // Fallback mode (no queue): resume a stalled run when the UI polls it.
    if (
      !c.env.SYNC_QUEUE &&
      (run.status === 'queued' || run.status === 'running') &&
      Date.now() - run.updatedAt.getTime() > STALE_RUN_MS
    ) {
      await transitionSyncRun(db, shop.id, id, ['queued', 'running'], run.status, {});
      await dispatchSync(c.env, c.executionCtx, { syncId: id, shopId: shop.id }, c.get('logger'));
    }

    const operations = await listSyncOperations(db, shop.id, id);
    const dto = toSyncRunDto(run);
    if (run.status === 'queued' || run.status === 'running') {
      // Live progress straight from the files, not the last saved counters.
      dto.filesSucceeded = operations.filter((op) => op.status === 'succeeded').length;
      dto.filesFailed = operations.filter((op) => op.status === 'failed').length;
      dto.filesSkipped = operations.filter((op) => op.status === 'skipped').length;
    }
    if (dto.canRestore) {
      const newer = await newerThemeChange(db, shop.id, run);
      if (newer) {
        dto.canRestore = false;
        dto.restoreNote = `A newer sync (${newer.commitSha.slice(0, 7)}) changed ${run.themeName} after this one. Undo that sync first to undo this one.`;
      }
    }
    return ok<SyncRunDetail>(c, { ...dto, operations: operations.map(toSyncOperationDto) });
  })
  .post('/history/:id/retry', syncLimiter, async (c) => {
    const id = parseOrThrow(uuidSchema, c.req.param('id'));
    const body = parseOrThrow(retrySyncSchema, await readJsonBody(c.req.raw));
    const { shop, userId } = c.get('auth');
    const db = getDb(c.env.DB);
    const run = await getSyncRun(db, shop.id, id);
    if (!run) throw new ApiError(404, 'NOT_FOUND', 'Sync not found');
    if (run.status !== 'failed' && run.status !== 'partially_failed') {
      throw new ApiError(409, 'CONFLICT', `A ${run.status} sync cannot be retried`);
    }
    if (!toSyncRunDto(run).canRetry) {
      throw new ApiError(409, 'CONFLICT', 'The backup of this update was restored; run the full update again instead');
    }

    const { isLive } = await assertWriteAllowed(c, run, body, { revalidateSource: true });
    const reset = await resetFailedOperations(db, shop.id, id);
    const queued = await transitionSyncRun(db, shop.id, id, ['failed', 'partially_failed'], 'queued', {
      attempt: run.attempt + 1,
      completedAt: null,
      errorDetails: null,
      options: { ...(run.options as object), confirmedLive: isLive, confirmedBy: userId },
    });
    if (!queued) throw new ApiError(409, 'CONFLICT', 'This sync changed state; refresh and try again');

    await dispatchSync(c.env, c.executionCtx, { syncId: id, shopId: shop.id }, c.get('logger'));
    c.get('logger').info('sync.retried', { syncId: id, resetOperations: reset, attempt: queued.attempt });
    return ok<SyncRun>(c, toSyncRunDto(queued), `Retrying ${reset} failed file(s)`, 202);
  })
  // No rate limiter: a large restore is several quick steps; the claim keeps them one at a time.
  .post('/history/:id/restore', async (c) => {
    const id = parseOrThrow(uuidSchema, c.req.param('id'));
    const body = parseOrThrow(retrySyncSchema, await readJsonBody(c.req.raw));
    const { shop, userId } = c.get('auth');
    const db = getDb(c.env.DB);
    const run = await getSyncRun(db, shop.id, id);
    if (!run) throw new ApiError(404, 'NOT_FOUND', 'Sync not found');
    if (!toSyncRunDto(run).canRestore) {
      throw new ApiError(409, 'CONFLICT', `This update cannot be put back (backups are kept for ${BACKUP_DAYS} days)`);
    }
    // Undoing an older sync would also put back what a newer one changed: newest first.
    const newer = await newerThemeChange(db, shop.id, run);
    if (newer) {
      throw new ApiError(
        409,
        'CONFLICT',
        `A newer sync (${newer.commitSha.slice(0, 7)}) changed ${run.themeName} after this one. Undo that sync first.`,
        { details: { newerSyncId: newer.id } },
      );
    }
    await assertWriteAllowed(c, run, body, { undo: true });
    // Before the first file: Undo puts back the version from before the sync, so a file changed in
    // Shopify since (for example an accessibility fix) would be lost. Ask first. Themes without a
    // fingerprint record cannot be checked.
    // Once an Undo has started writing, files it already put back differ from the record: not edits.
    const startedAlready = (run.options as { restoreStarted?: unknown } | null)?.restoreStarted === true;
    if (!startedAlready && body.acceptDirectEdits !== true) {
      const record = await getFingerprints(db, shop.id, run.themeId);
      if (record) {
        const paths = (await listSyncOperations(db, shop.id, id)).filter((op) => op.status === 'succeeded').map((op) => op.path);
        const current = await getThemeFilesMetadata(await adminClient(c), run.themeId, paths);
        const { changes } = compareWithRecord(record.files, current, paths);
        if (changes.length > 0) {
          throw new ApiError(
            422,
            'DIRECT_EDITS_FOUND',
            `${changes.length} file(s) this sync changed were changed again in Shopify since. Undo would replace them with the version from before the sync. Copy the Shopify change into GitHub first, or confirm that they may be replaced.`,
            { details: { files: changes.slice(0, 50) } },
          );
        }
      }
    }
    const claimed = await claimRestore(db, shop.id, id);
    if (!claimed) throw new ApiError(409, 'CONFLICT', 'This backup is already being restored; refresh in a moment');

    // One step per request, within Cloudflare's request limit (each file needs a backup read).
    const options = (claimed.options ?? {}) as Record<string, unknown>;
    const start = typeof options.restoreCursor === 'number' ? options.restoreCursor : 0;
    const countSoFar = typeof options.restoreCount === 'number' ? options.restoreCount : 0;
    const admin = await adminClient(c);
    let result;
    try {
      result = await restoreBackup({ db, admin, kv: c.env.KV, logger: c.get('logger'), legacyShopId: shop.legacyId }, claimed, {
        start,
        maxFiles: Math.max(5, subrequestBudget(c.env) - 15),
      });
    } catch (err) {
      await mergeRunOptions(db, shop.id, id, { restoring: null });
      throw err;
    }
    // From here files may have been put back (see the Shopify-edit check above).
    if (!startedAlready) await mergeRunOptions(db, shop.id, id, { restoreStarted: true });
    if (result.failed.length > 0) {
      // The step is repeated from the same file on the next try.
      await mergeRunOptions(db, shop.id, id, { restoring: null, restoreFailed: result.failed.slice(0, 50) });
      throw new ApiError(
        502,
        'SHOPIFY_ERROR',
        `${result.failed.length} file(s) could not be restored (${result.failed[0]!.path}: ${result.failed[0]!.message}). Try again.`,
        { details: { failed: result.failed.slice(0, 50) } },
      );
    }
    const count = countSoFar + result.restored + result.removed;
    if (result.next !== null) {
      await mergeRunOptions(db, shop.id, id, {
        restoring: null,
        restoreCursor: result.next,
        restoreTotal: result.total,
        restoreCount: count,
      });
      return ok<SyncRun>(
        c,
        toSyncRunDto((await getSyncRun(db, shop.id, id))!),
        `Restoring: ${result.next} of ${result.total} files`,
        202,
      );
    }
    await mergeRunOptions(db, shop.id, id, {
      restoring: null,
      restoreCursor: null,
      restoreTotal: null,
      restoreCount: null,
      restoreFailed: null,
      restoredAt: new Date().toISOString(),
      restoredFiles: count,
      restoredBy: userId,
    });
    // The restored files are Theme Sync's own work, not edits made in Shopify.
    const restoredPaths = (await listSyncOperations(db, shop.id, id)).filter((op) => op.status === 'succeeded').map((op) => op.path);
    await recordTouchedFiles(
      { db, admin, logger: c.get('logger') },
      { shopId: shop.id, themeId: run.themeId, paths: restoredPaths, syncId: id },
    );
    // A completed sync had moved the theme to its commit: move it back to the commit before it.
    if (run.status === 'succeeded' && run.branch) {
      const baseSha = typeof options.baseSha === 'string' ? options.baseSha : null;
      if (baseSha) {
        await saveLastSynced(db, shop.id, {
          themeId: run.themeId,
          branch: run.branch,
          commitSha: baseSha,
          commitMessage: await commitMessageFromHistory(db, shop.id, baseSha),
          syncId: null,
          syncedAt: new Date(),
        });
      } else {
        await deleteLastSynced(db, shop.id, run.themeId, run.branch);
      }
      try {
        await rewriteThemeSyncMarker(admin, await listLastSyncedForTheme(db, shop.id, run.themeId), {
          id: run.themeId,
          name: run.themeName,
          repository: run.repository,
        });
      } catch (err) {
        c.get('logger').warn('sync.undo_marker_failed', { syncId: id, error: String(err) });
      }
    }
    c.get('logger').info('sync.undone', { syncId: id, files: count, completedSync: run.status === 'succeeded' });
    return ok<SyncRun>(c, toSyncRunDto((await getSyncRun(db, shop.id, id))!), `Backup restored: ${count} file(s) put back`);
  });

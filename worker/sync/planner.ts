/**
 * Builds a sync plan (the "preview") without modifying the theme.
 *
 * commit_changes
 *   Uses the files GitHub lists for the selected commit (diff vs. first parent).
 *   added/modified/copied/changed → upsert; renamed → upsert new path and, if
 *   deletions are allowed, delete the old path; removed → delete if allowed.
 *   GitHub lists at most 3000 files per commit; larger commits produce a warning
 *   and should use full_snapshot.
 *
 * full_snapshot
 *   Uses the commit's full recursive tree, so it does not depend on the diff and
 *   works for any commit size up to GitHub's tree limit. Upserts every theme file
 *   in the tree. Never deletes theme files that are absent from the repository.
 *
 * Every path is validated (traversal, allowed theme directories) and filtered by
 * the ignore patterns before it is planned. Protected files are never deleted.
 */
import type {
  CodeIssue,
  CommitFile,
  DirectEdit,
  IncludedCommit,
  SyncChecks,
  ShopifyTheme,
  SyncPlanOperation,
  SyncPreferences,
  SyncPreview,
  SyncStrategy,
} from '../../shared/api-types';
import {
  PROTECTED_THEME_FILES,
  PATROL_PREVIEW_MESSAGE,
  THEME_SYNC_MARKER_PATH,
  isIgnored,
  isPatrolPreviewTheme,
  repoPathToThemePath,
  validateThemePath,
} from '../../shared/theme-paths';
import { createSyncPreview, undoneCommits, type Database, type NewSyncOperation } from '../lib/database';
import { GITHUB_MAX_COMMIT_FILES, type GitHubClient } from '../lib/github-client';
import type { Logger } from '../lib/logger';
import { ApiError } from '../lib/response';
import { planSelectedCommits } from './multi-commit';
import { resolveLastSynced } from './theme-state';
import {
  getTheme,
  getThemeFilesMetadata,
  listAllThemeFiles,
  type ShopifyGraphqlClient,
  type ThemeFileInfo,
} from '../lib/shopify-graphql';
import { bytesToBase64, gitBlobSha } from '../lib/crypto';
import { md5 } from '../lib/md5';
import { checkThemeFile, isCheckedFile } from './code-check';
import { compareWithRecord, getFingerprints, type FingerprintRecord } from './fingerprints';

export const PREVIEW_TTL_MS = 30 * 60 * 1000;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PLANNED_OPERATIONS = 5000;
/** Files downloaded for the code check while previewing; the rest are checked as they are applied. */
const MAX_CODE_CHECK_FILES = 150;
/** Files compared with their last synced version when looking for direct edits. */
const MAX_DIRECT_EDIT_DOWNLOADS = 60;

const firstLine = (message: string) => message.split('\n')[0] ?? '';

export interface PlanInput {
  shopId: string;
  userId: string | null;
  owner: string;
  repo: string;
  branch: string | null;
  commitSha: string;
  themeId: string;
  strategy: SyncStrategy;
  allowDeletes: boolean;
  preferences: SyncPreferences;
  includePaths?: string[];
  /** strategy "selected_commits": the selected commits (commitSha is the newest of them). */
  commitShas?: string[];
  /**
   * Files the preview may download for its checks (Cloudflare request limit). Files beyond it are
   * still code-checked when they are applied. Default: no extra limit.
   */
  downloadBudget?: number;
}

type PlannedOp = SyncPlanOperation;

function skip(path: string, sourcePath: string | null, changeType: string, reason: string): PlannedOp {
  return {
    path,
    sourcePath,
    previousPath: null,
    action: 'skip',
    changeType,
    existsInTheme: null,
    size: null,
    blobSha: null,
    skipReason: reason,
  };
}

/** Skip reason prefix for files excluded by the merchant's ignore patterns. */
export const IGNORED_REASON = 'Matches ignore pattern';
export const isIgnoredOp = (op: { skipReason: string | null }) => !!op.skipReason?.startsWith(IGNORED_REASON);

/** Maps a repository path to a validated theme path, or returns a skip reason. */
export function mapPath(
  repoPath: string,
  prefs: SyncPreferences,
): { ok: true; themePath: string } | { ok: false; reason: string; themePath: string | null } {
  const themePath = repoPathToThemePath(repoPath, prefs.themeRoot);
  if (themePath === null) return { ok: false, reason: `Outside theme root "${prefs.themeRoot}"`, themePath: null };
  if (themePath === THEME_SYNC_MARKER_PATH) return { ok: false, reason: 'Reserved for Theme Sync', themePath };
  const check = validateThemePath(themePath);
  if (!check.ok) return { ok: false, reason: check.reason, themePath };
  const ignoredBy = isIgnored(themePath, prefs.ignorePatterns);
  if (ignoredBy) return { ok: false, reason: `${IGNORED_REASON} "${ignoredBy}"`, themePath };
  return { ok: true, themePath };
}

/** Annotates commit files with their theme path (used by GET /api/commits/:sha/files). */
export function annotateCommitFiles(files: CommitFile[], prefs: SyncPreferences): CommitFile[] {
  return files.map((file) => {
    const mapped = mapPath(file.filename, prefs);
    return mapped.ok
      ? { ...file, themePath: mapped.themePath, themePathError: null }
      : { ...file, themePath: mapped.themePath, themePathError: mapped.reason };
  });
}

/** Pure planning step for commit_changes (exported for tests). */
export function planCommitChanges(
  files: CommitFile[],
  prefs: SyncPreferences,
  allowDeletes: boolean,
): { ops: PlannedOp[]; warnings: string[] } {
  const ops = new Map<string, PlannedOp>();
  const skipped: PlannedOp[] = [];
  const warnings: string[] = [];
  let deletesDisabled = 0;

  const put = (op: PlannedOp) => {
    const existing = ops.get(op.path);
    // An upsert of a path always wins over a delete of the same path (e.g. A→B rename + new A).
    if (!existing || (existing.action === 'delete' && op.action === 'upsert')) ops.set(op.path, op);
  };

  const planDelete = (repoPath: string, changeType: string) => {
    const mapped = mapPath(repoPath, prefs);
    if (!mapped.ok) {
      if (mapped.themePath !== null) skipped.push(skip(mapped.themePath, repoPath, changeType, mapped.reason));
      return;
    }
    if (PROTECTED_THEME_FILES.includes(mapped.themePath)) {
      skipped.push(skip(mapped.themePath, repoPath, changeType, 'Protected file is never deleted'));
      return;
    }
    if (!allowDeletes) {
      deletesDisabled++;
      skipped.push(skip(mapped.themePath, repoPath, changeType, 'Deletions are disabled for this sync'));
      return;
    }
    put({
      path: mapped.themePath,
      sourcePath: repoPath,
      previousPath: null,
      action: 'delete',
      changeType,
      existsInTheme: null,
      size: null,
      blobSha: null,
      skipReason: null,
    });
  };

  for (const file of files) {
    switch (file.status) {
      case 'added':
      case 'modified':
      case 'changed':
      case 'copied':
      case 'renamed': {
        const mapped = mapPath(file.filename, prefs);
        if (!mapped.ok) {
          skipped.push(skip(mapped.themePath ?? file.filename, file.filename, file.status, mapped.reason));
        } else if (!file.blobSha) {
          skipped.push(skip(mapped.themePath, file.filename, file.status, 'GitHub did not report a blob SHA'));
        } else {
          const previous = file.previousFilename ? mapPath(file.previousFilename, prefs) : null;
          put({
            path: mapped.themePath,
            sourcePath: file.filename,
            previousPath: previous && previous.ok ? previous.themePath : null,
            action: 'upsert',
            changeType: file.status,
            existsInTheme: null,
            size: null,
            blobSha: file.blobSha,
            skipReason: null,
          });
        }
        // A rename removes the old path; a copy does not.
        if (file.status === 'renamed' && file.previousFilename) planDelete(file.previousFilename, 'renamed');
        break;
      }
      case 'removed':
        planDelete(file.filename, 'removed');
        break;
      case 'unchanged':
        break;
    }
  }

  if (deletesDisabled > 0) {
    warnings.push(
      `${deletesDisabled} file(s) were removed or renamed away in this commit but will stay in the theme ` +
        'because deletions are disabled.',
    );
  }
  // Drop skips for paths that are otherwise planned.
  const finalSkips = skipped.filter((s) => !ops.has(s.path));
  return { ops: [...ops.values(), ...finalSkips], warnings };
}

interface TreeFile {
  repoPath: string;
  sha: string;
  size: number | null;
}

async function themeTree(
  github: GitHubClient,
  owner: string,
  repo: string,
  treeSha: string,
  prefs: SyncPreferences,
): Promise<ThemeTree> {
  const tree = await github.getTree(owner, repo, treeSha);
  if (tree.truncated) {
    throw new ApiError(
      422,
      'VALIDATION_ERROR',
      'The repository tree is too large for GitHub to list in one request. Set a theme root folder in Settings so only the theme directory is synced.',
    );
  }
  const files = new Map<string, TreeFile>() as ThemeTree;
  files.ignored = new Map<string, TreeFile & { reason: string }>();
  let outside = 0;
  for (const entry of tree.entries) {
    // Regular files only (skip symlinks 120000 and submodules 160000).
    if (entry.type !== 'blob' || !(entry.mode === '100644' || entry.mode === '100755')) continue;
    const mapped = mapPath(entry.path, prefs);
    const file = { repoPath: entry.path, sha: entry.sha, size: entry.size ?? null };
    if (mapped.ok) files.set(mapped.themePath, file);
    else if (mapped.themePath && mapped.reason.startsWith(IGNORED_REASON)) files.ignored.set(mapped.themePath, { ...file, reason: mapped.reason });
    else outside++;
  }
  files.outside = outside;
  return files;
}

/** Theme files of a commit tree, plus the files excluded by ignore patterns and the count of non-theme files. */
type ThemeTree = Map<string, TreeFile> & { outside: number; ignored: Map<string, TreeFile & { reason: string }> };

/** Whether `bytes` match a Shopify theme file checksum (hex or base64 MD5). */
export const md5Matches = (bytes: Uint8Array, checksum: string) => {
  const digest = md5(bytes);
  const hex = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
  return checksum.toLowerCase() === hex || checksum === bytesToBase64(digest);
};

/** Downloads for the code check: about 60% of the preview's download budget (the rest compares direct edits). */
const codeCheckBudget = (input: PlanInput) =>
  input.downloadBudget === undefined ? Infinity : Math.floor(input.downloadBudget * 0.6);

const codeCheckCandidates = (ops: PlannedOp[]) => ops.filter((op) => op.action === 'upsert' && isCheckedFile(op.path));

/** Files the code check downloads in the preview (the direct-edit check may use the rest of the budget). */
const codeCheckDownloads = (input: PlanInput, ops: PlannedOp[]) =>
  Math.min(codeCheckCandidates(ops).length, MAX_CODE_CHECK_FILES, codeCheckBudget(input));

/** At most this many not-compared paths are kept with the review (the count is always exact). */
const MAX_NOT_CHECKED_PATHS = 200;

/** Step 3: code check (Liquid / JSON) of the files that will be written. */
async function runCodeCheck(
  github: GitHubClient,
  input: PlanInput,
  ops: PlannedOp[],
): Promise<SyncChecks['code']> {
  const candidates = codeCheckCandidates(ops);
  const checked = candidates.slice(0, codeCheckDownloads(input, ops));
  const issues: CodeIssue[] = [];
  for (let i = 0; i < checked.length; i += 6) {
    await Promise.all(
      checked.slice(i, i + 6).map(async (op) => {
        const bytes = await github.getFileAtCommit(input.owner, input.repo, op.sourcePath ?? op.path, op.sourceCommitSha ?? input.commitSha);
        if (op.blobSha && (await gitBlobSha(bytes)) !== op.blobSha) {
          issues.push({ path: op.path, line: null, message: 'Downloaded content does not match the commit (integrity check failed)' });
          return;
        }
        issues.push(...checkThemeFile(op.path, bytes));
      }),
    );
  }
  issues.sort((a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0));
  return {
    status: issues.length > 0 ? 'failed' : 'passed',
    filesChecked: checked.length,
    filesDeferred: candidates.length - checked.length,
    issues,
  };
}

/**
 * Step 3: files the sync replaces or removes that were edited directly in
 * Shopify since the last sync — the theme's copy no longer matches the file
 * at the last synced commit.
 */
async function detectDirectEdits(
  github: GitHubClient,
  input: PlanInput,
  baseFiles: Map<string, TreeFile> | null,
  ops: PlannedOp[],
  existing: Map<string, ThemeFileInfo>,
  record: FingerprintRecord | null,
): Promise<SyncChecks['directEdits']> {
  if (record) {
    // Every file the sync writes or removes is compared with the app's record: no downloads, no limit.
    const { changes, notChecked } = compareWithRecord(
      record.files,
      existing,
      ops.filter((op) => op.action !== 'skip').map((op) => op.path),
    );
    return {
      status: changes.length > 0 || notChecked.length > 0 ? 'warning' : 'passed',
      files: changes,
      note:
        notChecked.length > 0
          ? `${notChecked.length} file(s) could not be checked for edits made in Shopify, so they may hold such edits.`
          : null,
      notChecked: { count: notChecked.length, paths: notChecked.slice(0, MAX_NOT_CHECKED_PATHS) },
    };
  }
  if (!baseFiles) {
    return { status: 'skipped', files: [], note: 'This theme has no last synced commit on this branch yet, so there is nothing to compare with.' };
  }
  const touched = ops.filter((op) => op.action !== 'skip' && existing.has(op.path));
  const found: DirectEdit[] = [];
  /** Files that could not be compared: they may hold edits made in Shopify, so they are never reported as clean. */
  const notChecked: string[] = [];
  const compare: { path: string; sha: string; checksum: string; updatedAt: string | null }[] = [];
  for (const op of touched) {
    const current = existing.get(op.path)!;
    if (!current.checksumMd5) {
      notChecked.push(op.path);
      continue;
    }
    const before = baseFiles.get(op.path);
    if (!before) found.push({ path: op.path, updatedAt: current.updatedAt });
    else compare.push({ path: op.path, sha: before.sha, checksum: current.checksumMd5, updatedAt: current.updatedAt });
  }
  // The direct-edit check may use every download the code check leaves unused.
  const budget = Math.max(0, (input.downloadBudget ?? Infinity) - codeCheckDownloads(input, ops));
  const limited = compare.slice(0, Math.min(MAX_DIRECT_EDIT_DOWNLOADS, budget));
  notChecked.push(...compare.slice(limited.length).map((item) => item.path));
  for (let i = 0; i < limited.length; i += 6) {
    await Promise.all(
      limited.slice(i, i + 6).map(async (item) => {
        const bytes = await github.getBlob(input.owner, input.repo, item.sha);
        if (!md5Matches(bytes, item.checksum)) found.push({ path: item.path, updatedAt: item.updatedAt });
      }),
    );
  }
  found.sort((a, b) => a.path.localeCompare(b.path));
  notChecked.sort();
  return {
    status: found.length > 0 || notChecked.length > 0 ? 'warning' : 'passed',
    files: found,
    note:
      notChecked.length > 0
        ? `${notChecked.length} file(s) could not be checked for edits made in Shopify, so they may hold such edits.`
        : null,
    notChecked: { count: notChecked.length, paths: notChecked.slice(0, MAX_NOT_CHECKED_PATHS) },
  };
}

/** At most this many included commits are inspected to show which commit changed each file. */
const MAX_ATTRIBUTED_COMMITS = 30;

/** Theme path → short SHAs (oldest first) of the included commits that changed it. */
async function filesPerCommit(
  github: GitHubClient,
  input: PlanInput,
  commits: IncludedCommit[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const inspected = commits.slice(-MAX_ATTRIBUTED_COMMITS);
  const lists = await Promise.all(
    inspected.map(async (c) => {
      try {
        return (await github.getAllCommitFiles(input.owner, input.repo, c.sha)).files;
      } catch {
        return [];
      }
    }),
  );
  inspected.forEach((c, i) => {
    for (const file of lists[i]!) {
      for (const repoPath of [file.filename, file.previousFilename]) {
        if (!repoPath) continue;
        const mapped = mapPath(repoPath, input.preferences);
        if (!mapped.themePath) continue;
        const list = out.get(mapped.themePath) ?? [];
        if (!list.includes(c.shortSha)) list.push(c.shortSha);
        out.set(mapped.themePath, list);
      }
    }
  });
  return out;
}

export async function buildSyncPreview(
  deps: { db: Database; github: GitHubClient; admin: ShopifyGraphqlClient; kv: KVNamespace; logger: Logger },
  input: PlanInput,
): Promise<SyncPreview> {
  const { db, github, admin, logger } = deps;

  // 1. Theme must exist in THIS shop (queried with this shop's own token).
  const theme: ShopifyTheme | null = await getTheme(admin, input.themeId);
  if (!theme) throw new ApiError(404, 'NOT_FOUND', 'Theme not found in this store');
  if (!theme.writable) {
    throw new ApiError(
      409,
      'THEME_NOT_WRITABLE',
      theme.processing ? 'The theme is still processing; try again shortly' : `A ${theme.role} theme cannot be modified`,
    );
  }
  if (isPatrolPreviewTheme(theme.name)) throw new ApiError(409, 'PATROL_PREVIEW_THEME', `${theme.name} ${PATROL_PREVIEW_MESSAGE}`);

  // 2. Commit (exact SHA) and its files.
  const commitData = await github.getAllCommitFiles(input.owner, input.repo, input.commitSha);
  if (commitData.commit.sha.toLowerCase() !== input.commitSha) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Commit SHA did not resolve exactly; use the full 40-character SHA');
  }

  // The commit this theme was last synced to from this branch (the "current" update),
  // recovered from the sync history or the theme's assets/theme-sync.json when needed.
  const last = input.branch
    ? await resolveLastSynced(deps, {
        shopId: input.shopId,
        themeId: theme.id,
        branch: input.branch,
        repository: `${input.owner}/${input.repo}`,
      })
    : undefined;
  if (input.strategy === 'since_last_sync' && last?.commitSha === input.commitSha) {
    throw new ApiError(
      409,
      'ALREADY_SYNCED',
      `${theme.name} is already on ${input.commitSha.slice(0, 7)} from ${input.branch}, so there is nothing new to push.`,
    );
  }

  // Updates between the last synced commit and the selected one that are not in the theme yet.
  let since: Awaited<ReturnType<GitHubClient['listCommitsUntil']>> | null = null;
  let strategy: SyncStrategy = input.strategy;
  const warnings: string[] = [];
  if (last && last.commitSha !== input.commitSha && strategy !== 'full_snapshot' && strategy !== 'selected_commits') {
    since = await github.listCommitsUntil(input.owner, input.repo, input.commitSha, last.commitSha, 300);
    const earlier = since.found ? since.commits.length - 1 : 0;
    if (strategy === 'commit_changes' && earlier > 0) {
      warnings.push(
        `Only the selected commit is pushed: ${earlier} earlier update(s) on ${input.branch} that are not in ${theme.name} yet are left out. ` +
          'Choose "From the last sync to the selected commit" to push them too.',
      );
    }
  }
  let baseFiles: ThemeTree | null = null;
  let baseMessage: string | null = last?.commitMessage ?? null;
  if (last) {
    try {
      const baseCommit = await github.getCommitPage(input.owner, input.repo, last.commitSha, 1, 1);
      baseMessage = baseCommit.commit.commit.message;
      baseFiles = await themeTree(github, input.owner, input.repo, baseCommit.treeSha, input.preferences);
    } catch (err) {
      if (!(err instanceof ApiError && (err.code === 'GITHUB_NOT_FOUND' || err.code === 'VALIDATION_ERROR'))) throw err;
    }
  }

  let ops: PlannedOp[];
  let themeListing: Awaited<ReturnType<typeof listAllThemeFiles>> | null = null;
  /** Multiple commits: files whose content also carries changes of unselected commits. */
  let conflicts: string[] = [];
  let commitsIncluded: IncludedCommit[] = [
    { sha: input.commitSha, shortSha: input.commitSha.slice(0, 7), message: commitData.commit.commit.message },
  ];

  if (strategy === 'since_last_sync' && !baseFiles) {
    warnings.push(
      last
        ? `The last synced commit ${last.commitSha.slice(0, 7)} no longer exists in the repository, so the complete theme from this commit is applied (nothing is removed).`
        : 'This theme has no last synced commit on this branch yet, so the complete theme from this commit is applied (nothing is removed).',
    );
    strategy = 'full_snapshot';
  }

  if (strategy === 'since_last_sync' && baseFiles && last) {
    // Every update between the last synced commit and the selected one, in one step.
    const targetFiles = await themeTree(github, input.owner, input.repo, commitData.treeSha, input.preferences);
    const walk = since ?? (await github.listCommitsUntil(input.owner, input.repo, input.commitSha, last.commitSha, 300));
    if (walk.found) {
      commitsIncluded = walk.commits
        .reverse()
        .map((c) => ({ sha: c.sha, shortSha: c.shortSha, message: c.message }));
    } else {
      const back = await github.listCommitsUntil(input.owner, input.repo, last.commitSha, input.commitSha, 300);
      if (back.found) {
        warnings.push(`This commit is older than the theme's last synced commit ${last.commitSha.slice(0, 7)}: the changes made after it are undone.`);
        commitsIncluded = back.commits.map((c) => ({ sha: c.sha, shortSha: c.shortSha, message: `Undo: ${firstLine(c.message)}` }));
      } else {
        warnings.push(`The last synced commit ${last.commitSha.slice(0, 7)} is not in this commit's history; the theme is changed to match this commit exactly.`);
      }
    }
    ops = [];
    let deletesDisabled = 0;
    for (const [path, file] of targetFiles) {
      const before = baseFiles.get(path);
      if (!before || before.sha !== file.sha) {
        ops.push({
          path,
          sourcePath: file.repoPath,
          previousPath: null,
          action: (file.size ?? 0) > MAX_FILE_BYTES ? 'skip' : 'upsert',
          changeType: before ? 'modified' : 'added',
          existsInTheme: null,
          size: file.size,
          blobSha: file.sha,
          skipReason: (file.size ?? 0) > MAX_FILE_BYTES ? 'File exceeds the 10 MB sync limit' : null,
        });
      }
    }
    for (const [path, file] of baseFiles) {
      if (targetFiles.has(path)) continue;
      if (PROTECTED_THEME_FILES.includes(path)) {
        ops.push(skip(path, file.repoPath, 'removed', 'Protected file is never deleted'));
      } else if (!input.allowDeletes) {
        deletesDisabled++;
        ops.push(skip(path, file.repoPath, 'removed', 'Deletions are disabled for this sync'));
      } else {
        ops.push({ path, sourcePath: file.repoPath, previousPath: null, action: 'delete', changeType: 'removed', existsInTheme: null, size: null, blobSha: null, skipReason: null });
      }
    }
    // Ignored files that changed are listed (never written or deleted).
    const baseIgnored = baseFiles.ignored;
    for (const [path, file] of targetFiles.ignored) {
      if (baseIgnored.get(path)?.sha !== file.sha) ops.push(skip(path, file.repoPath, baseIgnored.has(path) ? 'modified' : 'added', file.reason));
    }
    for (const [path, file] of baseIgnored) {
      if (!targetFiles.ignored.has(path) && !targetFiles.has(path)) ops.push(skip(path, file.repoPath, 'removed', file.reason));
    }
    if (deletesDisabled > 0) {
      warnings.push(`${deletesDisabled} file(s) removed since the last sync stay in the theme because deletions are disabled.`);
    }
  } else if (strategy === 'selected_commits') {
    if (!input.branch || !input.commitShas || input.commitShas.length < 2) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Select at least two commits of a branch');
    }
    const plan = await planSelectedCommits(github, {
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
      commitShas: input.commitShas,
      preferences: input.preferences,
      allowDeletes: input.allowDeletes,
    });
    if (plan.commitsIncluded[plan.commitsIncluded.length - 1]!.sha.toLowerCase() !== input.commitSha) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'commitSha must be the newest of the selected commits');
    }
    ops = plan.ops;
    commitsIncluded = plan.commitsIncluded;
    conflicts = plan.conflicts;
    warnings.push(...plan.warnings);
  } else if (strategy === 'commit_changes') {
    if (commitData.truncated) {
      warnings.push(
        `GitHub lists at most ${GITHUB_MAX_COMMIT_FILES} changed files per commit and this commit reached that ` +
          'limit. Some changes are missing from this plan; use the "Full snapshot" strategy instead.',
      );
    }
    if (commitData.commit.parents.length > 1) {
      warnings.push('This is a merge commit. Changed files are computed against its first parent.');
    }
    if (commitData.commit.parents.length === 0) {
      warnings.push('This is the repository\'s first commit; every file it contains is listed as added.');
    }
    const planned = planCommitChanges(commitData.files, input.preferences, input.allowDeletes);
    ops = planned.ops;
    warnings.push(...planned.warnings);
  } else {
    const targetFiles = await themeTree(github, input.owner, input.repo, commitData.treeSha, input.preferences);
    ops = [];
    for (const [path, file] of targetFiles) {
      if ((file.size ?? 0) > MAX_FILE_BYTES) {
        ops.push(skip(path, file.repoPath, 'snapshot', 'File exceeds the 10 MB sync limit'));
        continue;
      }
      ops.push({
        path,
        sourcePath: file.repoPath,
        previousPath: null,
        action: 'upsert',
        changeType: 'snapshot',
        existsInTheme: null,
        size: file.size,
        blobSha: file.sha,
        skipReason: null,
      });
    }
    for (const [path, file] of targetFiles.ignored) ops.push(skip(path, file.repoPath, 'snapshot', file.reason));
    if (targetFiles.outside) warnings.push(`${targetFiles.outside} repository file(s) are not theme files and were ignored.`);

    // Theme files that are not in the repository: deleted only when explicitly chosen.
    themeListing = await listAllThemeFiles(admin, theme.id);
    const missing = themeListing
      .map((f) => f.filename)
      .filter(
        (path) =>
          !targetFiles.has(path) &&
          path !== THEME_SYNC_MARKER_PATH &&
          !isIgnored(path, input.preferences.ignorePatterns) &&
          validateThemePath(path).ok,
      )
      .sort();
    for (const path of missing) {
      if (PROTECTED_THEME_FILES.includes(path)) {
        ops.push(skip(path, null, 'missing_in_git', 'Protected file is never deleted'));
      } else if (input.allowDeletes) {
        ops.push({ path, sourcePath: null, previousPath: null, action: 'delete', changeType: 'missing_in_git', existsInTheme: true, size: null, blobSha: null, skipReason: null });
      } else {
        ops.push(skip(path, null, 'missing_in_git', 'Not in the repository; kept because deleting was not selected'));
      }
    }
    const deletable = missing.filter((p) => !PROTECTED_THEME_FILES.includes(p)).length;
    if (deletable > 0) {
      warnings.push(
        input.allowDeletes
          ? `${deletable} theme file(s) are not in the repository and will be DELETED from the theme (review them below).`
          : `${deletable} theme file(s) are not in the repository and stay unchanged. Choose "Delete theme files that are not in the repository" to remove them.`,
      );
    }
  }

  // Which of the included commits changed each file, so the preview shows where every file comes from.
  if (strategy === 'commit_changes') {
    const short = input.commitSha.slice(0, 7);
    ops = ops.map((op) => ({ ...op, commits: [short] }));
  } else if (strategy === 'since_last_sync' && commitsIncluded.length > 0) {
    const fromCommits = await filesPerCommit(github, input, commitsIncluded);
    ops = ops.map((op) => ({ ...op, commits: fromCommits.get(op.path) ?? [] }));
  }

  if (input.includePaths && input.includePaths.length > 0) {
    const wanted = new Set(input.includePaths);
    ops = ops.filter((op) => wanted.has(op.path));
  }

  if (ops.length > MAX_PLANNED_OPERATIONS) {
    throw new ApiError(
      422,
      'VALIDATION_ERROR',
      `This sync would touch ${ops.length} files (limit ${MAX_PLANNED_OPERATIONS}). Narrow it with a theme root or ignore patterns.`,
    );
  }

  // 3. Compare against the target theme (metadata only).
  const writes = ops.filter((op) => op.action !== 'skip');
  const existing =
    strategy === 'full_snapshot' || writes.length > 250
      ? new Map((themeListing ?? (await listAllThemeFiles(admin, theme.id))).map((f) => [f.filename, f]))
      : await getThemeFilesMetadata(
          admin,
          theme.id,
          writes.map((op) => op.path),
        );

  ops = ops.map((op) => {
    if (op.action === 'skip') return op;
    const exists = existing.has(op.path);
    if (op.action === 'delete' && !exists) {
      return { ...op, action: 'skip', existsInTheme: false, skipReason: 'File is not present in the theme' };
    }
    return { ...op, existsInTheme: exists, size: op.size ?? existing.get(op.path)?.size ?? null };
  });

  if (input.preferences.ignorePatterns.includes('config/settings_data.json')) {
    // Only mention it when the commit actually touched it.
    if (ops.some((op) => op.path === 'config/settings_data.json')) {
      warnings.push('config/settings_data.json is excluded to preserve theme editor customizations.');
    }
  }
  if (theme.isLive) {
    warnings.push('This is the LIVE theme. Changes are visible to customers immediately after sync.');
  }

  // 4. Automatic checks (step 3) — before anything changes.
  const record = await getFingerprints(db, input.shopId, theme.id);
  const [code, directEdits] = await Promise.all([
    runCodeCheck(github, input, ops),
    detectDirectEdits(github, input, baseFiles, ops, existing, record),
  ]);
  if (code.filesDeferred > 0) warnings.push(`${code.filesDeferred} more file(s) are checked for code errors as they are applied.`);
  // Commits whose earlier sync to this theme was undone: applying them again needs an explicit OK.
  const undone = await undoneCommits(db, input.shopId, theme.id, input.branch);
  const reapplied =
    strategy === 'full_snapshot'
      ? [...undone.values()]
      : commitsIncluded
          .filter((c) => !c.message.startsWith('Undo: '))
          .map((c) => undone.get(c.sha.toLowerCase()))
          .filter((c): c is NonNullable<typeof c> => !!c);
  const checks: SyncChecks = { code, directEdits, undoneCommits: reapplied.slice(0, 50) };

  const summary = {
    creates: ops.filter((op) => op.action === 'upsert' && !op.existsInTheme).length,
    updates: ops.filter((op) => op.action === 'upsert' && op.existsInTheme).length,
    deletes: ops.filter((op) => op.action === 'delete').length,
    skipped: ops.filter((op) => op.action === 'skip' && !isIgnoredOp(op)).length,
    ignored: ops.filter(isIgnoredOp).length,
    total: ops.length,
  };

  // 5. Persist the plan so POST /api/sync executes exactly what was previewed.
  const syncId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
  const persisted: NewSyncOperation[] = ops.map((op) => ({
    path: op.path,
    sourcePath: op.sourcePath,
    previousPath: op.previousPath,
    action: op.action === 'delete' ? 'delete' : 'upsert',
    changeType: op.changeType,
    blobSha: op.blobSha,
    size: op.size,
    existsInTheme: op.existsInTheme,
    status: op.action === 'skip' ? 'skipped' : 'pending',
    skipReason: op.skipReason,
    sourceCommitSha: op.sourceCommitSha ?? null,
  }));

  const base = last && baseFiles ? { sha: last.commitSha, shortSha: last.commitSha.slice(0, 7), message: baseMessage } : null;
  await createSyncPreview(
    db,
    input.shopId,
    {
      id: syncId,
      repository: `${input.owner}/${input.repo}`,
      branch: input.branch,
      commitSha: input.commitSha,
      commitMessage: commitData.commit.commit.message.slice(0, 1000),
      themeId: theme.id,
      themeName: theme.name,
      themeRole: theme.role,
      strategy,
      filesChanged: summary.creates + summary.updates + summary.deletes,
      filesSkipped: summary.skipped,
      options: {
        allowDeletes: input.allowDeletes,
        themeRoot: input.preferences.themeRoot,
        ignored: summary.ignored,
        baseSha: base?.sha ?? null,
        commitsIncluded: commitsIncluded.slice(0, 100),
        conflicts: conflicts.slice(0, 100),
        checks,
      },
      initiatedBy: input.userId,
      previewExpiresAt: expiresAt,
    },
    persisted,
  );

  logger.info('sync.previewed', { syncId, commitSha: input.commitSha, themeId: theme.id, strategy, ...summary });

  return {
    syncId,
    expiresAt: expiresAt.toISOString(),
    base,
    commitsIncluded,
    conflicts,
    checks,
    repository: `${input.owner}/${input.repo}`,
    branch: input.branch,
    commit: { sha: input.commitSha, message: commitData.commit.commit.message },
    theme,
    strategy,
    operations: ops,
    summary,
    warnings,
    requiresLiveConfirmation: theme.isLive,
  };
}

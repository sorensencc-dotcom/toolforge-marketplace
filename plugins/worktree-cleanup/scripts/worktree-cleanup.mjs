#!/usr/bin/env node
/**
 * worktree-cleanup.mjs
 *
 * Companion runner matching plugins/worktree-cleanup/skills/worktree-cleanup/SKILL.md.
 * Zero external dependencies. Defaults to read-only (--audit / --dry-run).
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const REBUILDABLE_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
]);

const GIT_OP_SENTINELS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'rebase-merge',
  'rebase-apply',
];

const MTIME_ENTRY_CAP = 10_000;
const CMD_TIMEOUT_MS = 30_000;

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    path: process.cwd(),
    base: null,
    audit: false,
    dryRun: false,
    prune: false,
    yes: false,
    runLog: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--path' && argv[i + 1]) {
      opts.path = argv[++i];
    } else if (arg === '--base' && argv[i + 1]) {
      opts.base = argv[++i];
    } else if (arg === '--run-log' && argv[i + 1]) {
      opts.runLog = argv[++i];
    } else if (arg === '--audit') {
      opts.audit = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--prune') {
      opts.prune = true;
    } else if (arg === '--yes' || arg === '-y') {
      opts.yes = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  // --audit and --dry-run ALWAYS override --prune.
  opts.shouldPrune = Boolean(opts.prune && !opts.audit && !opts.dryRun);
  return opts;
}

export function defaultRunLogPath() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'worktree-cleanup', 'runs.jsonl');
  }
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'worktree-cleanup', 'runs.jsonl');
}

function normForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideOrEqual(targetPath, parentPath) {
  const t = normForCompare(targetPath);
  const p = normForCompare(parentPath);
  if (t === p) return true;
  const sep = path.sep;
  return t.startsWith(p.endsWith(sep) ? p : p + sep);
}

function runCmd(bin, args, { cwd, timeoutMs = CMD_TIMEOUT_MS } = {}) {
  const res = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return {
    ok: !res.error && res.status === 0,
    code: res.status ?? (res.error ? -1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || (res.error ? String(res.error.message || res.error) : ''),
  };
}

export function parseWorktreeListZ(raw) {
  const tokens = raw.split('\0');
  const entries = [];
  let cur = null;
  for (const token of tokens) {
    if (!token) {
      if (cur && cur.path) entries.push(cur);
      cur = null;
      continue;
    }
    if (token.startsWith('worktree ')) {
      if (cur && cur.path) entries.push(cur);
      cur = {
        path: token.slice('worktree '.length),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
    } else if (cur) {
      if (token.startsWith('HEAD ')) {
        cur.head = token.slice('HEAD '.length).trim();
      } else if (token.startsWith('branch ')) {
        const ref = token.slice('branch '.length).trim();
        cur.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (token === 'detached') {
        cur.detached = true;
      } else if (token === 'bare') {
        cur.bare = true;
      } else if (token === 'locked' || token.startsWith('locked ')) {
        cur.locked = true;
      } else if (token === 'prunable' || token.startsWith('prunable ')) {
        cur.prunable = true;
      }
    }
  }
  if (cur && cur.path) entries.push(cur);
  return entries;
}

export function parseStatusPorcelainV2Z(raw) {
  const tokens = raw.split('\0');
  const hasBranchOid = tokens.some((t) => t.startsWith('# branch.oid '));
  if (!hasBranchOid) return { ok: false, reason: 'missing-branch-oid-header' };

  let head = null;
  let branch = null;
  let dirtyCount = 0;
  const ignored = [];
  let expectRenameSource = false;

  for (const token of tokens) {
    if (!token) continue;
    if (expectRenameSource) {
      expectRenameSource = false;
      continue;
    }
    if (token.startsWith('# branch.oid ')) {
      const val = token.slice('# branch.oid '.length).trim();
      if (val && val !== '(initial)') head = val;
    } else if (token.startsWith('# branch.head ')) {
      const val = token.slice('# branch.head '.length).trim();
      if (val && val !== '(detached)') branch = val;
    } else if (token.startsWith('1 ') || token.startsWith('2 ')) {
      dirtyCount += 1;
      if (token.startsWith('2 ')) expectRenameSource = true;
    } else if (token.startsWith('u ') || token.startsWith('? ')) {
      dirtyCount += 1;
    } else if (token.startsWith('! ')) {
      ignored.push(token.slice(2));
    }
  }
  return { ok: true, head, branch, dirtyCount, ignored };
}

export function isRealDirectoryWithin(worktreePath, relPath) {
  const cleanRel = relPath.replace(/[\\/]+$/, '');
  const parts = cleanRel.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  let cur = path.resolve(worktreePath);
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

export function partitionIgnoredEntries(worktreePath, ignoredEntries) {
  const rebuildable = [];
  const nonDependency = [];
  for (const rawRel of ignoredEntries) {
    const cleanRel = rawRel.replace(/[\\/]+$/, '');
    const base = path.basename(cleanRel);
    const isDirSyntax = rawRel.endsWith('/') || rawRel.endsWith('\\');
    if (
      isDirSyntax &&
      REBUILDABLE_DIRS.has(base) &&
      isRealDirectoryWithin(worktreePath, cleanRel)
    ) {
      rebuildable.push(rawRel);
    } else {
      nonDependency.push(rawRel);
    }
  }
  return { rebuildable, nonDependency };
}

export function countStatusSuppressedZ(raw) {
  return raw
    .split('\0')
    .filter((entry) => entry.startsWith('S ') || (entry.length >= 2 && entry[1] === ' ' && /^[a-z]$/.test(entry[0])))
    .length;
}

export function hasSubmoduleGitlinkZ(raw) {
  return raw.split('\0').some((entry) => entry.startsWith('160000 '));
}

export function parseReflogEpochIso(raw) {
  const match = /HEAD@\{(\d+)\}/.exec(raw.trim());
  if (!match) return null;
  const sec = Number.parseInt(match[1], 10);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return new Date(sec * 1000).toISOString();
}

export function classifyStashes(raw, branch) {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let branchMatch = false;
  let unknownOwner = false;
  for (const line of lines) {
    const match = /^stash@\{\d+\}:\s+(?:WIP on|On)\s+([^:]+):/.exec(line);
    if (!match) {
      unknownOwner = true;
      continue;
    }
    const label = match[1].trim();
    if (!label || label === '(no branch)') {
      unknownOwner = true;
    } else if (branch && label === branch) {
      branchMatch = true;
    }
  }
  return { branchMatch, unknownOwner };
}

function parseGitHubRepo(remoteUrl) {
  const m = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
    remoteUrl.trim(),
  );
  return m ? m[1] : null;
}

function detectOrphanDirs(repoPath, registeredPaths) {
  const regSet = new Set(registeredPaths.map(normForCompare));
  const orphans = [];
  for (const rel of ['.worktrees', path.join('.claude', 'worktrees')]) {
    const container = path.join(repoPath, rel);
    let st;
    try {
      st = fs.lstatSync(container);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    let items;
    try {
      items = fs.readdirSync(container, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (!item.isDirectory()) continue;
      const full = path.resolve(container, item.name);
      if (!regSet.has(normForCompare(full))) {
        orphans.push(full);
      }
    }
  }
  return orphans;
}

function newestMtimeBounded(worktreePath, skipRelPaths) {
  const skipSet = new Set(skipRelPaths.map((p) => normForCompare(path.join(worktreePath, p))));
  let newestMs = 0;
  let seen = 0;
  const stack = [path.resolve(worktreePath)];
  while (stack.length > 0 && seen < MTIME_ENTRY_CAP) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= MTIME_ENTRY_CAP) break;
      seen += 1;
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (skipSet.has(normForCompare(full))) continue;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
      if (st.isDirectory()) stack.push(full);
    }
  }
  return newestMs > 0 ? new Date(newestMs).toISOString() : null;
}

function checkLiveProcesses(worktreePath) {
  const target = path.resolve(worktreePath);
  const pids = new Set();
  if (process.platform === 'win32') {
    const ps = runCmd('pwsh', [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
    ]);
    if (!ps.ok) return { ok: false, pids: [] };
    try {
      const parsed = ps.stdout.trim() ? JSON.parse(ps.stdout) : [];
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      const needle = target.toLowerCase();
      for (const row of rows) {
        if (!row || row.ProcessId === process.pid) continue;
        const exe = String(row.ExecutablePath || '').toLowerCase();
        const cmd = String(row.CommandLine || '').toLowerCase();
        if (exe.includes(needle) || cmd.includes(needle)) {
          pids.add(Number(row.ProcessId));
        }
      }
    } catch {
      return { ok: false, pids: [] };
    }
    // Optional Sysinternals handle.exe probe (no rename probe ever).
    const whereHandle = runCmd('where.exe', ['handle.exe']);
    if (whereHandle.ok) {
      const h = runCmd('handle.exe', ['-accepteula', '-nobanner', target]);
      if (h.ok) {
        for (const m of h.stdout.matchAll(/pid:\s*(\d+)/gi)) {
          pids.add(Number.parseInt(m[1], 10));
        }
      }
    }
    return { ok: true, pids: [...pids].filter((n) => Number.isInteger(n) && n > 0) };
  }

  const lsof = runCmd('lsof', ['+D', target]);
  if (lsof.code === -1) return { ok: false, pids: [] };
  if (lsof.stdout.trim()) {
    for (const line of lsof.stdout.split(/\r?\n/).slice(1)) {
      const cols = line.trim().split(/\s+/);
      const pid = Number.parseInt(cols[1], 10);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    }
  }
  return { ok: true, pids: [...pids] };
}

function resolveBaseRef(repoPath, requestedBase) {
  if (requestedBase) {
    if (runCmd('git', ['-C', repoPath, 'rev-parse', '--verify', `origin/${requestedBase}`]).ok) {
      return `origin/${requestedBase}`;
    }
    return requestedBase;
  }
  const sym = runCmd('git', ['-C', repoPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (sym.ok && sym.stdout.trim()) return sym.stdout.trim();
  if (runCmd('git', ['-C', repoPath, 'rev-parse', '--verify', 'origin/main']).ok) return 'origin/main';
  return 'main';
}

function checkGhMergedPr(repoPath, branch, headSha, baseRef) {
  const remoteRes = runCmd('git', ['-C', repoPath, 'remote', 'get-url', 'origin']);
  if (!remoteRes.ok) return { state: 'unknown', proof: null };
  const slug = parseGitHubRepo(remoteRes.stdout);
  if (!slug) return { state: 'unknown', proof: null };
  const owner = slug.split('/')[0];
  const baseShort = baseRef.replace(/^origin\//, '');
  const gh = runCmd('gh', [
    'pr',
    'list',
    '--repo',
    slug,
    '--head',
    `${owner}:${branch}`,
    '--state',
    'all',
    '--limit',
    '100',
    '--json',
    'number,state,mergedAt,headRefOid,headRepositoryOwner,baseRefName',
  ]);
  if (!gh.ok) return { state: 'unknown', proof: null };
  let rows;
  try {
    rows = JSON.parse(gh.stdout);
  } catch {
    return { state: 'unknown', proof: null };
  }
  if (!Array.isArray(rows)) return { state: 'unknown', proof: null };
  let mergedMatch = null;
  for (const pr of rows) {
    const headOwner = pr?.headRepositoryOwner?.login || '';
    if (headOwner.toLowerCase() !== owner.toLowerCase()) continue;
    if (pr?.baseRefName !== baseShort) continue;
    if (pr.state === 'OPEN') return { state: 'open', proof: null };
    if (pr.state === 'MERGED' && pr.mergedAt && pr.headRefOid === headSha) {
      mergedMatch = `gh-pr:#${pr.number}@${headSha}`;
    }
  }
  return mergedMatch ? { state: 'merged', proof: mergedMatch } : { state: 'none', proof: null };
}

function appendRunLog(logPath, record) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');
}

function removeRebuildableDirs(worktreePath, rebuildableRels) {
  for (const rel of rebuildableRels) {
    const cleanRel = rel.replace(/[\\/]+$/, '');
    if (!isRealDirectoryWithin(worktreePath, cleanRel)) continue;
    const full = path.join(worktreePath, cleanRel);
    fs.rmSync(full, { recursive: true, force: true });
  }
}

async function confirmPrune(targets) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    process.stderr.write(`About to remove ${targets.length} safe worktree(s):\n`);
    for (const t of targets) process.stderr.write(`  - ${t.path} (${t.branch}, ${t.merge_proof})\n`);
    rl.question('Proceed? [y/N] ', (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

async function main() {
  const opts = parseArgs();
  if (opts.help) {
    process.stdout.write(
      'Usage: node worktree-cleanup.mjs [--path <dir>] [--base <branch>] [--audit|--dry-run|--prune] [--yes] [--run-log <file>]\n',
    );
    return;
  }

  const repoPath = path.resolve(opts.path);
  const runId = randomUUID();
  const timestamp = new Date().toISOString();
  const runLogPath = path.resolve(opts.runLog || defaultRunLogPath());

  const wtRes = runCmd('git', ['-C', repoPath, 'worktree', 'list', '--porcelain', '-z']);
  if (!wtRes.ok) {
    throw new Error(`git worktree list failed: ${wtRes.stderr || `exit ${wtRes.code}`}`);
  }

  const registered = parseWorktreeListZ(wtRes.stdout);
  const mainPath = registered[0]?.path ? path.resolve(registered[0].path) : repoPath;
  const cwd = path.resolve(process.cwd());
  const baseRef = resolveBaseRef(repoPath, opts.base);
  const candidatePaths = registered.map((r) => path.resolve(r.path));

  if (candidatePaths.some((p) => isPathInsideOrEqual(runLogPath, p))) {
    throw new Error(`Refusing run_log_path inside a candidate worktree: ${runLogPath}`);
  }

  const audited = [];
  const prunablePaths = [];

  for (let i = 0; i < registered.length; i += 1) {
    const rec = registered[i];
    const wtPath = path.resolve(rec.path);
    const blockers = [];

    if (i === 0 || normForCompare(wtPath) === normForCompare(mainPath)) blockers.push('main-worktree');
    if (rec.bare) blockers.push('bare-worktree');
    if (rec.locked) blockers.push('locked-worktree');
    if (isPathInsideOrEqual(cwd, wtPath)) blockers.push('cwd-or-ancestor');

    if (rec.prunable) {
      prunablePaths.push(wtPath);
      blockers.push('prunable-missing');
      audited.push({
        path: wtPath,
        branch: rec.branch,
        commit: rec.head || '',
        is_clean: null,
        is_merged: null,
        merge_proof: null,
        ignored_non_dependency: [],
        ignored_rebuildable: [],
        status_suppressed_count: 0,
        live_pids: [],
        age: { last_commit_at: null, head_reflog_at: null, newest_mtime: null, age_days: null },
        blockers,
        state: 'blocked',
      });
      continue;
    }

    const statusRes = runCmd('git', [
      '-C',
      wtPath,
      'status',
      '--porcelain=v2',
      '--branch',
      '-z',
      '--untracked-files=all',
      '--ignored=matching',
    ]);
    const parsedStatus = statusRes.ok ? parseStatusPorcelainV2Z(statusRes.stdout) : { ok: false };
    if (!parsedStatus.ok) {
      blockers.push('git-probe-failed');
      audited.push({
        path: wtPath,
        branch: rec.branch,
        commit: rec.head || '',
        is_clean: null,
        is_merged: null,
        merge_proof: null,
        ignored_non_dependency: [],
        ignored_rebuildable: [],
        status_suppressed_count: 0,
        live_pids: [],
        age: { last_commit_at: null, head_reflog_at: null, newest_mtime: null, age_days: null },
        blockers,
        state: 'unknown',
      });
      continue;
    }

    const headSha = parsedStatus.head || rec.head || '';
    const branch = rec.detached ? null : parsedStatus.branch || rec.branch;
    const isClean = parsedStatus.dirtyCount === 0;
    const { rebuildable, nonDependency } = partitionIgnoredEntries(wtPath, parsedStatus.ignored);
    if (nonDependency.length > 0) blockers.push('ignored-non-dependency-files');

    const lsV = runCmd('git', ['-C', wtPath, 'ls-files', '-z', '-v']);
    let statusSuppressedCount = 0;
    let probeUnknown = false;
    if (!lsV.ok) {
      blockers.push('git-probe-failed');
      probeUnknown = true;
    } else {
      statusSuppressedCount = countStatusSuppressedZ(lsV.stdout);
      if (statusSuppressedCount > 0) blockers.push('git-status-suppressed');
    }

    const lsStage = runCmd('git', ['-C', wtPath, 'ls-files', '-z', '--stage']);
    if (!lsStage.ok) {
      blockers.push('git-probe-failed');
      probeUnknown = true;
    } else if (hasSubmoduleGitlinkZ(lsStage.stdout)) {
      blockers.push('worktree-submodules');
    }

    const stashRes = runCmd('git', ['-C', wtPath, 'stash', 'list']);
    if (!stashRes.ok) {
      blockers.push('git-probe-failed');
      probeUnknown = true;
    } else {
      const stashInfo = classifyStashes(stashRes.stdout, branch);
      if (stashInfo.branchMatch) blockers.push('stashed-worktree');
      if (stashInfo.unknownOwner) blockers.push('stash-ownership-unknown');
    }

    for (const sentinel of GIT_OP_SENTINELS) {
      const gp = runCmd('git', ['-C', wtPath, 'rev-parse', '--git-path', sentinel]);
      if (!gp.ok) {
        blockers.push('git-probe-failed');
        probeUnknown = true;
        break;
      }
      const sentinelPath = path.resolve(wtPath, gp.stdout.trim());
      if (fs.existsSync(sentinelPath)) {
        blockers.push(`git-op-in-progress:${sentinel}`);
      }
    }

    let isMerged = null;
    let mergeProof = null;
    if (!branch) {
      blockers.push('detached-head');
      isMerged = null;
    } else if (headSha) {
      const shallowRes = runCmd('git', ['-C', wtPath, 'rev-parse', '--is-shallow-repository']);
      const isShallow = shallowRes.ok && shallowRes.stdout.trim() === 'true';
      const ancRes = runCmd('git', ['-C', repoPath, 'merge-base', '--is-ancestor', headSha, baseRef]);
      if (ancRes.ok) {
        isMerged = true;
        mergeProof = `ancestor:${baseRef}`;
      } else {
        const ghRes = checkGhMergedPr(repoPath, branch, headSha, baseRef);
        if (ghRes.state === 'merged') {
          isMerged = true;
          mergeProof = ghRes.proof;
        } else {
          isMerged = false;
          if (ghRes.state === 'open') blockers.push('open-pull-request');
          if (isShallow) blockers.push('shallow-history');
        }
      }
    }

    const logRes = runCmd('git', ['-C', wtPath, 'log', '-1', '--format=%cI']);
    const lastCommitAt = logRes.ok && logRes.stdout.trim() ? logRes.stdout.trim() : null;
    const reflogRes = runCmd('git', ['-C', wtPath, 'reflog', 'show', '-1', '--date=unix', '--format=%gd', 'HEAD']);
    const headReflogAt = reflogRes.ok ? parseReflogEpochIso(reflogRes.stdout) : null;
    const newestMtime = newestMtimeBounded(wtPath, rebuildable);
    const refMs = newestMtime ? Date.parse(newestMtime) : lastCommitAt ? Date.parse(lastCommitAt) : NaN;
    const ageDays = Number.isFinite(refMs)
      ? Math.max(0, Math.round(((Date.now() - refMs) / 86_400_000) * 10) / 10)
      : null;

    const procRes = checkLiveProcesses(wtPath);
    if (!procRes.ok || procRes.pids.length > 0) blockers.push('live-process-or-lock');

    const state = probeUnknown
      ? 'unknown'
      : !isClean
        ? 'dirty'
        : blockers.length > 0
          ? 'blocked'
          : isMerged === true
            ? 'safe'
            : 'active';

    audited.push({
      path: wtPath,
      branch,
      commit: headSha,
      is_clean: isClean,
      is_merged: isMerged,
      merge_proof: mergeProof,
      ignored_non_dependency: nonDependency,
      ignored_rebuildable: rebuildable,
      status_suppressed_count: statusSuppressedCount,
      live_pids: procRes.pids,
      age: {
        last_commit_at: lastCommitAt,
        head_reflog_at: headReflogAt,
        newest_mtime: newestMtime,
        age_days: ageDays,
      },
      blockers: [...new Set(blockers)],
      state,
    });
  }

  for (const orphanPath of detectOrphanDirs(repoPath, candidatePaths)) {
    audited.push({
      path: orphanPath,
      branch: null,
      commit: '',
      is_clean: null,
      is_merged: null,
      merge_proof: null,
      ignored_non_dependency: [],
      ignored_rebuildable: [],
      status_suppressed_count: 0,
      live_pids: [],
      age: { last_commit_at: null, head_reflog_at: null, newest_mtime: null, age_days: null },
      blockers: ['unregistered-worktree'],
      state: 'blocked',
    });
  }

  const safeTargets = audited.filter((w) => w.state === 'safe');
  const pruned = [];
  let status = 'AUDITED';

  if (opts.shouldPrune) {
    const confirmed = opts.yes ? true : await confirmPrune(safeTargets);
    if (confirmed && safeTargets.length > 0) {
      for (const target of safeTargets) {
        const baseRecord = {
          run_id: runId,
          repo: repoPath,
          path: target.path,
          branch: target.branch,
          head_sha: target.commit,
          merge_proof: target.merge_proof,
          ignored_rebuildable: target.ignored_rebuildable,
        };
        appendRunLog(runLogPath, { timestamp: new Date().toISOString(), event: 'planned', ...baseRecord });
        let rmRes = runCmd('git', ['-C', repoPath, 'worktree', 'remove', target.path]);
        if (!rmRes.ok && target.ignored_rebuildable.length > 0) {
          removeRebuildableDirs(target.path, target.ignored_rebuildable);
          rmRes = runCmd('git', ['-C', repoPath, 'worktree', 'remove', target.path]);
        }
        if (rmRes.ok) {
          target.state = 'pruned';
          pruned.push(target.path);
          appendRunLog(runLogPath, { timestamp: new Date().toISOString(), event: 'removed', ...baseRecord });
        } else {
          appendRunLog(runLogPath, {
            timestamp: new Date().toISOString(),
            event: 'failed',
            error: rmRes.stderr || `exit ${rmRes.code}`,
            ...baseRecord,
          });
        }
      }
      if (prunablePaths.length > 0) {
        runCmd('git', ['-C', repoPath, 'worktree', 'prune']);
      }
      status = pruned.length > 0 ? 'PRUNED' : 'NOOP';
    } else {
      status = 'NOOP';
    }
  }

  const output = {
    timestamp,
    run_id: runId,
    run_log_path: opts.shouldPrune ? runLogPath : null,
    audited_worktrees: audited,
    pruned_worktrees: pruned,
    status,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`worktree-cleanup error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

---
name: worktree-cleanup
description: Audit, safely triage, and prune git worktrees across local repositories.
compatibility: claude-code
---

# Worktree cleanup

## Trigger

Invoke this skill when:
- Git worktree listings contain orphaned, stale, or merged directories.
- Branch switches fail due to linked worktree locks.
- Disk reclamation passes target `.claude/worktrees/` or local scratch trees.

## Input schema

Default mode is read-only (`--audit` / `--dry-run`).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `--path` | string | No | Root path to scan for git repositories (default: current directory). |
| `--base` | string | No | Base branch for merge checks (default: repo `origin/HEAD` or `main`). |
| `--audit` | boolean | No | Read-only scan of all registered worktrees, orphan directories, and tracking metadata (default). |
| `--triage` | boolean | No | Classify worktrees into `active`, `dirty`, `blocked`, `unknown`, and `safe` sets. |
| `--prune` | boolean | No | Delete qualified `safe` worktrees and unregister metadata. Requires explicit user confirmation. |
| `--dry-run` | boolean | No | Report scheduled prune actions without mutating filesystem state. |

**Flag precedence:** `--dry-run` and `--audit` ALWAYS override `--prune`. Never mutate the filesystem or Git metadata without `--prune` AND explicit user confirmation.

## Output schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["timestamp", "run_id", "run_log_path", "audited_worktrees", "pruned_worktrees", "status"],
  "properties": {
    "timestamp": { "type": "string", "format": "date-time" },
    "run_id": { "type": "string" },
    "run_log_path": { "type": ["string", "null"] },
    "audited_worktrees": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["path", "branch", "commit", "is_clean", "is_merged", "blockers", "state"],
        "properties": {
          "path": { "type": "string" },
          "branch": { "type": ["string", "null"] },
          "commit": { "type": "string" },
          "is_clean": { "type": ["boolean", "null"] },
          "is_merged": { "type": ["boolean", "null"] },
          "merge_proof": { "type": ["string", "null"] },
          "ignored_non_dependency": { "type": "array", "items": { "type": "string" } },
          "ignored_rebuildable": { "type": "array", "items": { "type": "string" } },
          "status_suppressed_count": { "type": "integer", "minimum": 0 },
          "live_pids": { "type": "array", "items": { "type": "integer" } },
          "age": {
            "type": "object",
            "properties": {
              "last_commit_at": { "type": ["string", "null"], "format": "date-time" },
              "head_reflog_at": { "type": ["string", "null"], "format": "date-time" },
              "newest_mtime": { "type": ["string", "null"], "format": "date-time" },
              "age_days": { "type": ["number", "null"] }
            }
          },
          "blockers": { "type": "array", "items": { "type": "string" } },
          "state": { "type": "string", "enum": ["active", "dirty", "blocked", "unknown", "safe", "pruned"] }
        }
      }
    },
    "pruned_worktrees": {
      "type": "array",
      "items": { "type": "string" }
    },
    "status": { "type": "string", "enum": ["AUDITED", "PRUNED", "NOOP"] }
  }
}
```

State classification:
- `safe`: strictly `is_clean === true && is_merged === true && blockers.length === 0`.
- `unknown`: any required Git probe failed or returned incomplete output (`is_clean: null` when status failed).
- `dirty`: tracked, staged, or untracked changes present (`is_clean === false`).
- `blocked`: one or more `blockers` present (e.g., unmerged, detached HEAD, ignored non-dependency files, suppressed status flags, submodules, stashes, in-progress Git ops, shallow history, live processes/locks, unregistered orphan).
- `active`: excluded boundary or in-use worktree.
- `pruned`: removed during an approved `--prune` run.

## Execution workflow

### 1. Discovery & boundaries (fail closed)

- Run `git worktree list --porcelain -z`. Abort immediately on non-zero exit or timeout.
- Always exclude: the main worktree, bare or `locked` worktrees, the current working directory (`CWD`), and any ancestor directory of `CWD`.
- Record already-missing (`prunable`) entries separately so `git worktree prune` cleans their metadata after removals.
- Scan `.worktrees/` and `.claude/worktrees/` for unregistered orphan directories and surface them as read-only entries in `audited_worktrees` with blocker `unregistered-worktree` (never auto-delete).

### 2. Cleanliness, ignored files, index flags, submodules, stashes, and Git ops (fail closed)

- **Status:** Run `git -C <path> status --porcelain=v2 --branch -z --untracked-files=all --ignored=matching`. Require exit code `0` AND a `# branch.oid ` header; otherwise classify as `unknown` with blocker `git-probe-failed` and `is_clean: null`.
- **Ignored entries (`! `):** Match basename on real directories only (reject symlinks, junctions, and Windows `ReparsePoint`), supporting nested paths such as `packages/*/node_modules/`.
  - Default `ignored_rebuildable` allowlist (strictly): `node_modules`, `.venv`, `venv`, `__pycache__`, `.pytest_cache`. Do NOT include `dist/`, `build/`, or `target/`.
  - Place every other ignored entry in `ignored_non_dependency` and add blocker `ignored-non-dependency-files`.
- **Suppressed index flags:** Run `git -C <path> ls-files -z -v`. Non-zero exit => `unknown`. Record count of entries with `S ` (`skip-worktree`) or lowercase `[a-z] ` (`assume-unchanged`) in `status_suppressed_count`; if `> 0`, add blocker `git-status-suppressed`.
- **Submodules:** Run `git -C <path> ls-files -z --stage`. Any `160000 ` gitlink entry adds blocker `worktree-submodules`.
- **Stashes:** Run `git -C <path> stash list`. Failed probe => `unknown`. Any stash labeled for the worktree's branch adds blocker `stashed-worktree`; any stash with unknown branch ownership adds blocker `stash-ownership-unknown`.
- **In-progress Git ops:** Check `MERGE_HEAD`, `REBASE_HEAD`, `CHERRY_PICK_HEAD`, `rebase-merge`, and `rebase-apply` by resolving each via `git -C <path> rev-parse --git-path <name>` (NEVER hardcode `<path>/.git/...`).

### 3. Merge proof & informational age

- **Detached HEAD:** If `branch === null`, add blocker `detached-head` (do not assume merged; leave `is_merged: null` or `false` with blocker).
- **Shallow history:** Run `git -C <path> rev-parse --is-shallow-repository`. If `true`, add blocker `shallow-history` unless merge is proven via the GitHub PR check below.
- **Ancestor check:** Prefer `origin/<base>` (note local `<base>` may be stale if un-fetched) and run `git merge-base --is-ancestor <head_sha> <base_ref>`. On exit `0`, set `is_merged: true` and `merge_proof: "ancestor:<base_ref>"`.
- **Squash-merged / rebased PR check:** When ancestor check fails, run read-only:
  `gh pr list --repo <owner/repo> --head <owner>:<branch> --state all --limit 100 --json number,state,mergedAt,headRefOid,headRepositoryOwner,baseRefName`
  Verify `headRepositoryOwner` and `baseRefName` match, reject if any `OPEN` PR exists, and require a `MERGED` PR whose `headRefOid` equals the exact `HEAD` SHA (`merge_proof: "gh-pr:#<num>@<sha>"`).
- **Informational age (NOT a hard blocker; no 14-day gate):**
  - `last_commit_at`: `git -C <path> log -1 --format=%cI`
  - `head_reflog_at`: `git -C <path> reflog show -1 --date=unix --format=%gd HEAD`, parse epoch seconds from `HEAD@{<epoch>}`, and convert to ISO-8601 UTC (`null` if empty/disabled).
  - `newest_mtime`: bounded filesystem walk (cap 10,000 entries), skipping `.git` and `ignored_rebuildable` roots.

### 4. Live processes & Windows file locks

- Do NOT perform rename probes (never mutate disk during read-only checks).
- **Windows:** Check via Windows Restart Manager API (`RmGetList`) or `handle.exe`, plus `Get-CimInstance Win32_Process` inspecting `ExecutablePath` and `CommandLine` for references to `<path>`.
- **macOS/Linux:** Check via `lsof +D <path>` or `/proc` (`cwd`, `exe`, `fd`).
- Populate `live_pids` with any matching PIDs. Any active holder or unavailable/failed lock probe adds blocker `live-process-or-lock`.

### 5. Pre-removal JSONL run log & safe removal

- Default `run_log_path`: `$env:LOCALAPPDATA\worktree-cleanup\runs.jsonl` (Windows) or `$HOME/.local/state/worktree-cleanup/runs.jsonl` (POSIX). Reject `run_log_path` if it lies inside any candidate worktree.
- Before and after each removal attempt, append paired JSONL entries correlated by `run_id` and `event` (`"planned" | "removed" | "failed"`) containing: `timestamp`, `run_id`, `event`, `repo`, `path`, `branch`, `head_sha`, `merge_proof`, and `ignored_rebuildable`.
- Only remove entries classified `safe` when `--prune` is active (not overridden by `--dry-run`/`--audit`) and the user explicitly confirmed.
- Prefer plain `git worktree remove <path>` (without `--force`). If blocked by verified `ignored_rebuildable` directories, delete only real directories (never follow symlinks, junctions, or Windows `ReparsePoint`) and retry plain removal. Require explicit user confirmation before ever using `--force`.
- Run `git worktree prune` only after removals to clean already-missing (`prunable`) metadata.

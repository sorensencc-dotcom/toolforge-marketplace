# Worktree cleanup

Audit, triage, and prune git worktrees across local repositories.

## Overview

Stale git worktrees accumulate across multi-branch and multi-agent development sessions, consuming disk space and locking branches. This plugin defaults to read-only discovery and safety checks before any confirmed removal of linked worktrees.

## Quick start

Audit active worktrees without modifying state (default read-only mode):
```bash
claude plugin exec worktree-cleanup -- --audit
```

Run a dry-run against a specific base branch (defaults to `origin/HEAD` or `main`):
```bash
claude plugin exec worktree-cleanup -- --dry-run --base main
```

Prune safe, merged worktrees (requires explicit user confirmation; `--dry-run` and `--audit` always override `--prune`):
```bash
claude plugin exec worktree-cleanup -- --prune --base main
```

### Flags

- `--audit` / `--dry-run`: Read-only mode (default). Always overrides `--prune`.
- `--base <branch>`: Base branch for merge proof (default: `origin/HEAD` or `main`).
- `--prune`: Remove eligible worktrees after explicit user confirmation.

## Features

- **Fail-closed Git probes**: Discovers worktrees via `git worktree list --porcelain -z` and inspects each with `status --porcelain=v2 --branch -z --untracked-files=all --ignored=matching`, `ls-files -v` (`skip-worktree` / `assume-unchanged`), submodule/stash checks, and `rev-parse --git-path` for in-progress operations.
- **Ignored-file separation**: Treats non-dependency ignored files (for example `.env` and secrets) as a hard blocker while allowing only verified real rebuildable dependency/cache directories (`node_modules`, `.venv`, `venv`, `__pycache__`, `.pytest_cache`) without following symlinks, junctions, or Windows reparse points.
- **Squash-aware merge proof & age triage**: Verifies merges via `origin/<base>` ancestry or read-only `gh pr list` checks matching exact repository, owner, base branch, and `HEAD` SHA. Reports commit, reflog, and bounded mtime age as informational signals rather than a 14-day hard blocker.
- **Read-only lock & process checks**: Detects active holders without renaming or mutating files—using Windows Restart Manager / `handle.exe` plus `Win32_Process` on Windows, and `lsof` / `/proc` on POSIX.
- **Safe removal & audit logging**: Records paired pre-removal JSONL entries keyed by `run_id` and `event` (`planned`, `removed`, `failed`), removes eligible worktrees with plain `git worktree remove` (no default `--force`), runs `git worktree prune` only afterward for already-missing metadata, and surfaces unregistered `.worktrees/` / `.claude/worktrees/` directories as read-only entries.

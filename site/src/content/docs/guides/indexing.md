---
title: Indexing a Project
description: Full index, incremental sync, and the file watcher.
---

## Initialize and index

```bash
cd your-project
codegraph init      # creates .codegraph/ and builds the full graph — one step
```

`codegraph init` creates a workspace in the current directory or at the explicit path you pass. It builds the graph and creates an editable `config.yaml` without replacing an existing one. If the target is inside another CodeGraph workspace, `init` refuses to run unless you pass `--force` to create a separate local index. To enroll the current subdirectory in the parent instead, run `codegraph index` without a path.

## Full vs. incremental

```bash
codegraph index           # rebuild from scratch when run at the workspace root
codegraph index --reuse   # scan in place and reuse compatible unchanged results
codegraph index --resume  # recover compatible committed work from an interrupted index
codegraph index --force   # also permit an otherwise unsafe broad root
codegraph sync            # incremental — only changed files
```

`sync` only reparses changed files. Automatic sync batches edits according to the background configuration; manual `codegraph sync` applies them immediately. Use `codegraph sync --verify-content` after a timestamp-preserving copy or restore, when unchanged file metadata may hide changed contents.

`index --reuse` checks file contents and refreshes changed sources without replacing the database. If extraction settings or the engine version are incompatible with stored results, it re-extracts in place. `index --resume` recovers a compatible interrupted build, rescanning the checkout rather than restarting at an exact scan position. Both target the nearest workspace when no path is supplied; an explicit path must name the workspace itself.

Resume also requires recorded proof that the interrupted run used the same workspace scope and extraction settings. Incompatible or older unproven runs are refused. In-place indexing refuses uncertain discovery and retains previous results for unreadable files; other verified files may have been updated, and the run is reported as incomplete. Files whose earlier extraction stored an error are retried.

## After an upgrade

A new CodeGraph release often reads code better than the last, and an index built by the older engine misses what the new one adds. `codegraph upgrade` reminds you to rebuild, and `codegraph status` tells you when an index predates the engine you're running, naming the version that built it. Your agent is told too: in each session, the first answer CodeGraph gives it for such a project opens with a one-time warning like this one:

```
⚠️ This project's CodeGraph index predates the running extraction engine. It was built
with CodeGraph v1.6.3 (extraction 28); the running engine is CodeGraph v1.6.4 (extraction 29).
Answers can miss symbols and relationships this engine adds. Indexing is the user's decision:
they can run `codegraph index` in the project to rebuild it.
```

Run `codegraph index` to rebuild. Only a full index picks up the new engine's improvements: `sync` leaves files that didn't change as the older engine read them, and says so when it finishes.

## Stay fresh automatically

When your agent (Claude Code, Cursor, Codex, opencode, Hermes, Gemini, Antigravity, Kiro, GitHub Copilot, IBM Bob, Factory Droid, Windsurf, Qwen Code, DeepSeek Harness, Grok Build, Kimi Code, Qoder CLI, Pi) launches `codegraph serve --mcp`, automatic sync follows the workspace's configured rate. Freshness warnings identify pending edits while they wait. Manual `codegraph sync` remains available when you need changes applied immediately.

### 1. File watcher and periodic automatic sync

When background indexing is enabled, `serve --mcp` starts a native file watcher (FSEvents on macOS, inotify on Linux, ReadDirectoryChangesW on Windows) over the configured directories. File changes are coalesced into automatic syncs, with periodic rescans to recover missing native events. `.codegraph/config.yaml` controls the rate:

```yaml
background:
  enabled: true
  intervalSeconds: 600
```

Set `enabled: false` or `intervalSeconds: 0` to disable automatic indexing. Manual `sync` and `index` always run immediately. Existing projects with no YAML background stanza keep the legacy event debounce, configurable through `CODEGRAPH_WATCH_DEBOUNCE_MS` (100–60000ms), and gain periodic rescans. See [Configuration](/codegraph/getting-started/configuration/) for directory selection, exclusions, and live config reload.

**Tunable for large projects**: some of the graph's links are rebuilt across the whole project rather than file by file — the hops through callbacks, events and other dynamic dispatch that static parsing can't see. On a large TypeScript or Vue repository nearly every sync rebuilds them. `CODEGRAPH_SYNTH_MIN_INTERVAL_MS` sets the least time, in milliseconds, between two of those rebuilds in a running server: from `1000` (one second) to `86400000` (24 hours). A rebuild that comes due sooner is put off, not dropped: a later sync runs it once the interval is up, or a timer does if no edit follows. A full `codegraph index` is never held back. Unset, or outside that range, every sync rebuilds them as before. The cost: until a put-off rebuild runs, those callback and event links can be up to the interval behind your code, and tool output doesn't say so.

### 2. Per-file staleness banner — covers pending changes

Between a write and the next configured sync, a file can be newer on disk than in the index. If a tool response references a pending file, it adds a staleness banner:

```
⚠️ Some files referenced below were edited since the last index sync —
their codegraph entries may be stale:
  - src/Widget.ts (edited 800ms ago, pending sync)
For accurate content of those specific files, Read them directly.
The rest of this response is fresh.

## Code Context
…
```

Agents can read the named files for current content while waiting for sync; the freshness warning remains separate from the configured background rate.

Pending files **not** referenced by the response surface as a small footer instead (`(Note: N file(s) elsewhere in this project are pending index sync but were not referenced above: …)`). Either way, the signal is explicit.

### 3. Connect-time catch-up — covers gaps when the MCP server wasn't running

When background indexing is enabled, connection-time catch-up reconciles files changed while the server was stopped. Disabling background indexing also disables this automatic catch-up. Request-time freshness checks still identify stale answers, and manual sync remains available immediately.

### Verify what the watcher sees

`codegraph_status` exposes the pending set first-class — useful for an agent asking "is the index caught up?" in one call. It also shows which CodeGraph built the index and which one is running, so the agent can see when an index predates the engine ([After an upgrade](#after-an-upgrade)):

```
codegraph_status →
  **CodeGraph Status**
  …
  **Index built with:** CodeGraph v1.6.4 (extraction 29)
  **Running CodeGraph:** v1.6.4 (extraction 29)
  **Re-index recommended:** no
  …
  **Pending sync:**
  - src/Widget.ts (edited 1200ms ago, pending sync)
```

This section lists edits known to the watcher. Its absence does not rule out a periodic rescan or a disabled watcher.

### When manual `codegraph sync` makes sense

Use manual sync when you need an update before the next background batch, or in these cases:

- **Background indexing is disabled.** Use manual sync with `background.enabled: false`, `intervalSeconds: 0`, or `CODEGRAPH_NO_WATCH=1`. `CODEGRAPH_NO_DAEMON=1` selects direct MCP mode and does not by itself disable watching.
- **Pre-flight before a CI run.** If you're scripting against the index outside an agent session, run `codegraph sync` before querying it. Use `--verify-content` when file timestamps cannot be trusted; the configured scan scope and exclusions still apply.

If an in-scope source change remains missing after a successful automatic batch or periodic reconciliation, please file an issue with a reproduction.

> See the v0.9.5 release notes for the [staleness banner (#403)](https://github.com/colbymchenry/codegraph/releases/tag/v0.9.5) and the connect-time catch-up (#414); both shipped together.

## Check status

```bash
codegraph status
```

Reports node/edge/file counts, the active SQLite backend, and the journal mode. It also says when something needs attention: indexed files that are missing their symbols, named with what to run; a language none of whose files yielded a symbol; a `codegraph index` rebuilding the project in another process, which makes the numbers a snapshot of the rebuild; or an index built by an older CodeGraph. See the [CLI reference](/codegraph/reference/cli/#status) for the details and `--strict`. In an agent session, the MCP-side `codegraph_status` additionally surfaces the **Pending sync:** block described above.

## What gets indexed

Supported source files within `directories`, minus explicit `exclude` patterns, dependency/build directories excluded by default (`node_modules`, `vendor`, `dist`, …), anything your `.gitignore` excludes, and files over 4 MiB (4,194,304 bytes). See [Configuration](/codegraph/getting-started/configuration/).

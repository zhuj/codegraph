---
id: PG-2026-12-02-alpha-adoption
title: Compare and integrate useful alpha changes
created: 2026-12-02
updated: 2026-12-02
status: completed
tags:
  - upstream-port
  - alpha-integration
  - linux
---

# Compare and integrate useful alpha changes

## Comparison snapshots and scope

The requested comparison is between:

- The completed port, `my/fixes-1.6.7` at
  `9c782b4df4f4ba1ecb7fe45059c7d74119cf0d83`.
- The supplied alpha branch, `my/fixes-1.6.7-alpha` at
  `075e1eedeb08830568b1fa552d9212294202df77`.
- Their common upstream release, v1.6.7 at
  `1dd70eb2f9987e2110f8962557f467f6107a94ae`.

The completed port had seven commits above the release; alpha had 25. Their
snapshots differed in 93 paths. This integration selects and adapts useful
behavior on the existing port's linear history. It does not merge alpha's
history or replace the already validated port wholesale. The alpha branch and
the original `my/fixes-1.6.5` source branch remain unchanged.

The [file comparison record](2026-12-02-alpha-file-comparison.json) lists all 93
paths with the original port, alpha and combined blob hashes. It distinguishes
43 exact alpha adoptions, 28 retained port files and 22 composed adaptations,
and names additional changed paths that were identical in the two starting
snapshots.

The user established Linux as the relevant platform. All execution and CI
validation in this integration target Linux; Windows-specific upgrade repairs
and a Windows CI matrix are outside the scope. Package versions remain 1.6.7.

## Adoption decisions

| Area | Adopted from alpha | Existing port retained or additional adaptation |
| --- | --- | --- |
| Workspace writes | Bind requests to workspace and physical storage identity; recheck after waits; require regular DB leaves across worker opens | Keep lock handoff, scoped lock lifetime, and the stricter Git-pointer checks |
| Reuse and interrupted indexing | Validate complete scope/extraction proof, delay graph-row replacement until observations are reliable, retry stored extraction failures | Keep schema 18 compatibility and extraction version 30; existing valid completed graphs remain usable |
| Read-only opens | Skip YAML and ignore-file repair writes | Keep read-only query workers and migration behavior |
| YAML validation | Separate pure validation from filesystem access and redact parser excerpts | Keep descriptor-bounded reads, descriptor cache stamps, atomic edits, FIFO/growth/link tests; also silence source-bearing YAML warnings |
| Bun launchers | Ignore project dotenv files, including watchdog re-execution | Keep Bun 1.4.5, verified archive caching and runtime compatibility |
| Installation | Validate full release-version input before installer invocation/download | Apply Linux/shared logic; retain existing installation and checksum protections |
| MCP telemetry | Authenticate each session's telemetry veto; count eligible replies in the caller under live consent; preserve legacy-daemon fallback | Keep default-off behavior and development-build suppression; add an explicit simultaneous mixed-consent test |
| Telemetry queues | Refuse a new consent identity if old claims cannot be discarded; prevent relabelling a claimed batch after identity rotation | Keep payload schema 3 separate from on-disk queue version 2 |
| Explore inventory | Share one inventory snapshot across named/general rendering and retry advisory inventory once after failure | Keep upstream definition-preservation fallback, answer sizing and monotonic budgets; no full statistics query |
| Test isolation | Put scratch under the isolated home, clear ambient tool capability overrides, shorten socket fixtures | Keep the port's stronger migration, lock, object-member, TypeScript and source-cache regressions |
| Package metadata | Align the UI workspace lockfile version with 1.6.7 | No dependency-range or package-version change |
| Documentation | Correct runtime and per-session consent descriptions | Keep accurate background scheduling, manual sync, resume/reuse and 4 MiB limit documentation |

Alpha's new hardening work is concentrated in `43238a29`, `d31a7644`,
`0205475e`, `6cbd0738`, `09aaf13b` and `075e1eed`; its CI expansion also includes
`a425e6e6`. The comparison additionally adopted useful integration choices
already present in alpha's port commits, including Explore's shared inventory
and telemetry queue handling.

## Important composed behavior

### Storage and reuse are bound to observed state

Registration captures the expected workspace and physical index directory
before asynchronous work. It checks those identities again after waits and
before opening the index. The main connection, store worker, resolver workers
and maintenance paths use the pinned storage, and worker open/recycle paths
refuse non-regular database leaves.

In-place indexing observes discovery before graph-row cleanup and reads each
source before replacing that file's results. It retains results for an unreadable
file and reports the run as incomplete; other verified files may already have
been updated. A source-read failure remains visible under `--quiet`. Completed-row
reuse requires the current extraction version, matching scope and extraction
inputs, matching file contents and language, and no stored extraction error.
Interrupted recovery additionally needs the run's recorded extraction-input
marker; older or mismatched unproven runs are refused. Stored failures are
retried, including failures from worker extraction.

These are graph-preservation guarantees, not a byte-identical database promise:
Git freshness/synthesis metadata and ordinary database recovery or WAL work
can change before a later proof refusal.

The internal extraction version remains 30. The adopted work changes storage,
observation and recovery contracts rather than extraction semantics for valid
input. Missing or incompatible run/row proofs invalidate unsafe reuse directly.
Alpha's version-31 bump predates its proof-hardening commit and is unnecessary
for this composition. Schema 18 and all migration compatibility tests remain.

### YAML diagnostics do not disclose the document

The pure validator is shared by readers and editors. The existing opened-file
descriptor checks and 1 MiB read limit remain unchanged. Supported ordinary
reads and comment-preserving atomic writes retain their prior behavior.

Review found one gap beyond alpha: converting a YAML collection key could emit
a warning containing the original key before the validator returned its
redacted error. The composed parser disables that library diagnostic path;
tests cover malformed syntax, unresolved aliases, editor failures and the
collection-key warning. Explicit, bounded validation errors remain available.

### Consent belongs to the calling MCP session

The launcher negotiates an authenticated session veto before forwarding MCP
traffic. The daemon does not count those tool calls. The launcher counts each
matched reply under its current consent, so one caller's environment does not
decide another caller's policy. Internal lifecycle probes request the same veto.

A daemon that cannot confirm support is not trusted with that session. Modern
writer ownership permits a read-only local fallback; a legacy PID-only live
lock still prevents fallback. Explicit shell telemetry overrides are not
propagated into a newly spawned shared daemon, while an update-check veto is
preserved. The early CLI hook also avoids recording `serve --no-telemetry`
before the MCP action runs.
The flag may reuse a capable existing daemon but does not start or replace one;
environment vetoes may start a daemon after shell-only telemetry settings are
removed. Legacy clients without the negotiated veto retain daemon-side policy.

The new concurrency test holds an opted-in caller and an opted-out caller at
an explicit bounded barrier after their first replies, with both sessions
still connected. Both then issue another call. The test requires both replies
and exactly two opted-in calls in one rollup, with no opted-out usage. Existing
sequential, legacy-daemon and live-revocation cases remain.

### Preserve the existing performance work

The packed SourceSlices offsets, 32 MiB/128-entry cache, benchmark script and
regression cases are unchanged. The earlier approximately 250-times result
remains a measurement of its specific large-file slicing workload, not a new
measurement of this integration or of complete indexing.

Explore now uses one cheap inventory read for its normal and definition-repair
rendering. If the first read fails, advisory text may retry it once; a second
failure does not discard the answer or fall back to full graph statistics.
Tests assert the lookup counts and the returned definitions, including the
two-file caller cap and recovered advisory output.

## Fresh validation

The combined source was frozen after implementation and independent review.
The initial serialized setup rebuilt the engine/viewer and ran six critical
suites: workspace config, config editing, descriptor I/O, recreate lock
lifetime, custom/upstream migration compatibility, and lazy engine loading.

| Check | Result |
| --- | --- |
| Build and initial critical tests | Passed: 6 files, 82 tests, 27.84 seconds |
| Shell/JavaScript syntax | Passed for bundle builder, Linux installer and npm shim |
| Linux CI workflow shape | 90 unique existing compatibility suites plus 4 real-daemon suites; Ubuntu only |
| Full local suite | 13,490 passed, 101 failed, 2 expected failures and 70 skipped across 1,046 files in 1,013.18 seconds; socket qualifications below |
| Regression gate against pristine v1.6.7 | Passed: 172 projects and 171 growth cases in 18.7 minutes; no failures or baseline exceptions |
| Linux CI compatibility step | Passed: 90 files, 2,665 tests passed and 46 skipped in 316.84 seconds |
| Linux CI real-daemon step | Passed: 4 files, 55 tests passed with no skips in 29.95 seconds |

The full suite uses Node 24.22.3 and the installed Bun 1.4.5 binary:

```bash
CODEGRAPH_TEST_BUN=/path/to/bun npm test -- --maxWorkers=4 \
  --reporter=default --reporter=json --outputFile=/path/to/results.json
```

The full run exited 1: 1,025 files passed, 19 failed and two were skipped.
All 95 previously failing cases recur with the same case names and normalized
initial messages. All 13 unhandled errors explicitly identify `EPERM` from
Unix-socket `listen` calls. Two new lifecycle cases also directly show
`listen EPERM`; four new telemetry cases fail during daemon startup/attachment,
with three cleanup assertions masking the original startup wait failure.
Those four messages do not themselves expose `EPERM`, so their classification
is qualified. All six new local daemon failures passed the working-socket
Linux CI step. No non-socket failure was observed.

There are 63 added cases compared with the prior complete run: 57 pass locally,
and the six new daemon cases account for the entire increase in failures.
The [structured full-suite analysis](2026-12-02-alpha-full-suite-analysis.json)
records exact failing cases, the prior-run comparison and these qualifications.
The local suite is not entirely green; its JSON reporter includes the two
expected failures among passes, while this report keeps the console categories.

The gate uses the existing runtime-safe harness against the separate pristine
v1.6.7 build. Expected graph results and thresholds are unchanged:

```bash
CODEGRAPH_REGRESSION_CACHE=/path/to/regression-cache npm run gate -- \
  --against /path/to/pristine-v1.6.7/dist
```

The new Linux workflow retains its normal compatibility environment, then
unsets `CODEGRAPH_NO_DAEMON` for `serve-no-telemetry`,
`mcp-projectpath-lifecycle`, `mcp-writer-lock` and `daemon-proof`. This gives
the changed consent/ownership protocol real Unix-socket coverage outside the
local environment's known listener restriction.

The implementation snapshot is published as
`b22749efbc892215201a30643c2f58297811f08d`, with tree
`86ca808f7c722825fcf4393bb368de0d39537ad3`.
[Linux validation run #21](https://github.com/zhuj/codegraph/actions/runs/46826448008)
passed on that exact commit. The real-daemon step passed all eight consent
cases, 16 proof cases, 25 lifecycle cases and six writer-lock cases.

The first local gate attempt was interrupted by SIGKILL (exit 137) after the
170 generated projects, during the pristine baseline's `real/engine-v1.6.5`
index and before final reporting or growth checks. Memory pressure while the
full suite ran concurrently is plausible, but not conclusively attributable
from the available counters. That attempt is incomplete, not a passing gate;
its progress dots do not establish that its accumulated checks were clean.
The unchanged gate then passed serially after the full suite, with the same
expected results, thresholds and runtime flags:

```text
PASS: 172 projects, 171 growth cases, 18.7 minutes
```

The completed run exited 0 with no GRAPH, ANSWERS, SPEED, GROWTH or SETUP
failures, and no notes or baseline exceptions. Its OOM-kill counter stayed at
2 from start to finish. The expected graph data is byte-identical to the
implementation commit (SHA-256
`2d30c71aae3da1e283d90a7cd6382d100abced82693c0cfb594fc539ed979ed7`).
No source or compiled-output changes were made during either validation run.

## Commit organization and preservation

| Published commit | Purpose |
| --- | --- |
| `bba3bc45` | Workspace/storage binding, extraction proof, safe read-only opens and YAML diagnostics |
| `cd218a1a` | Bun input isolation, version validation, per-session telemetry and consent queues |
| `1f2185b6` | Shared Explore inventory and fallback/advisory coverage |
| `b22749ef` | Isolated fixtures, UI lock metadata and Linux compatibility/real-daemon CI |
| Documentation commit containing this report | User-facing behavior descriptions and completed comparison/validation evidence |

The history stays linear above the existing completed port. An independent
read-only audit verified every implementation commit's local and published
tree hash, its subject and its parent chain. Publication uses the connected
GitHub Git-data API; the branch update is guarded by the previously observed
head, and the published file trees match the local source used for validation.

Preserved artifacts include schema-18 migration coverage, recreate-lock
lifetime coverage, safe descriptor I/O coverage, object-member reuse and FTS
checks, TypeScript variance/type-star composition, the original source-slicing
benchmark and previous validation records. The regression runtime flags and
Linux-only scope remain in place.

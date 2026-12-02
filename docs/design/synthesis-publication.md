# Synthesized-edge publication: progress and bounded differential writes

Implemented on `my/fixes-1.6.7`, following the
[large-graph linking proposal](large-graph-linking.md).

## Problem and scope

The former `SynthesisStage.publish` deleted every synthesized edge and inserted
the entire staged result again. It also replaced all synthesis-input paths.
Consequently, a sync whose derived graph barely changed still maintained every
affected edge index and wrote a large WAL transaction. The publication connection
used raw SQLite defaults, including an approximately 2 MiB main page cache in the
measured runtime. The UI entered `publishing-links` with no denominator and gave
no information about which publication step was active.

The existing deletion predicate already used the partial synthesis-site index.
Repeated scans of all ordinary edges were not the normal-schema bottleneck.

This change covers publication after synthesis has produced its staged result.
The broader proposal's streamed producers, global memory admission, path-based
linking execution and versioned generation architecture remain separate work.

## Publication algorithm

1. Report the initial pressure/writer wait, then acquire `BEGIN IMMEDIATE`.
2. Snapshot existing synthesized edge IDs into a private temporary table. With
   progress enabled, stream the source cursor into batches of 500 IDs and yield
   between progress updates. Exhaust this cursor before changing main edges.
3. Walk the ID snapshot in pages of 2,000 actual rows. Retain an edge only when
   the stage contains its normalized identity and exact stored payload; delete
   removed or changed edges.
4. Walk staged rows in pages of 2,000 actual rows and insert missing identities.
   An unchanged edge does not even attempt `INSERT OR IGNORE` into main, avoiding
   unnecessary insert-trigger and sequence/index work.
5. Reconcile input paths in bounded lexical pages. Retain common paths, remove
   departed dependencies, and add new paths only when they still exist in the
   indexed `files` table.
6. Commit edges and input dependencies together, apply post-publication pressure
   handling, and only then report completion.

The snapshot contains IDs rather than graph payloads. Main and temporary caches
are explicitly configured at `cache_size=-64000` and `temp.cache_size=-8192`
(62.5 MiB and 8 MiB suggestions). `temp_store=FILE` is set before creating
temporary objects. These settings bound the requested page caches; they are not
a process-wide memory guarantee. No persistent index is removed and no schema
migration is required.

File-backed temporary storage follows SQLite's configured temporary directory.
For large Linux jobs, `SQLITE_TMPDIR` can select an existing writable directory
on a disk filesystem with sufficient free space. A temporary directory mounted
as tmpfs still consumes memory. The setting should be supplied when launching
the process; this code does not change SQLite's process-global temporary-directory
configuration. See [SQLite temporary-file storage](https://www.sqlite.org/tempfiles.html).

Keyset pages advance through existing IDs. A sparse ID above 2^32 or 2^40 does
not cause millions of empty numerical windows. Input-path pages similarly
advance past the saved last path, even when some earlier paths were retained.

## Exact graph and transaction behavior

Synthesis ownership still uses the guarded, non-null `metadata.synthesizedBy`
expression. Provenance alone does not identify ownership: Go method containment
can be structural. Malformed metadata, null ownership and ordinary base edges
are preserved.

Identity still normalizes nullable line/column values with `IFNULL(..., -1)`.
Payload equality separately compares the actual nullable coordinates, exact
metadata bytes and provenance. A `NULL` to `-1` coordinate change, a provenance
change, or a differently serialized JSON payload is published faithfully.

The stage continues to choose pass-order winners before publication. Base-edge
identity collisions keep the existing `INSERT OR IGNORE` behavior, including
base rows created after the stage was opened.

One transaction covers all main changes. Other connections see the previous
complete result until commit, and then the new complete result. Failed edge or
input writes roll back both sets. Rollback is best-effort so an SQLite operation
that already rolled back cannot have its original error masked by a second
`ROLLBACK` failure. Checkpoint/backpressure calls remain outside the transaction.

This retains the existing atomic publication model. A publication that genuinely
changes most edges can still produce a large transaction and WAL. The manifest
architecture in the broader proposal is needed to change that model safely.

## Progress and diagnostics

The existing public progress fields carry publication information:

```text
phase: publishing-links
detail: current publication step
current / total: rows processed in that step
```

The measured steps are preparation, comparison, staged-row application and input
updates. They count examined rows, including unchanged rows. This makes a mostly
unchanged sync progress honestly instead of displaying only its few writes.

Waiting, committing and the post-commit database-pressure check have unknown work
denominators and remain indeterminate. They are named explicitly. The pressure
hook can trigger or wait for a checkpoint when its thresholds require it; it
does not unconditionally checkpoint the database. Completion is emitted only after
commit and post-publication backpressure succeed, using the real number of
compared/staged/input rows and `completed: true`. An empty run does not invent a
row. Stopping without explicit completion produces an incomplete TTY summary,
including when an earlier comparison substep reached 100 percent.

TTY progress shows the gauge and substep. Redirected output emits stage changes
and ten-percent milestones; verbose output resets its percentage throttle for
each substep. Publication percentages are floored so 9,999 of 10,000 rows cannot
round up to 100 percent.

`CODEGRAPH_SYNTH_TIMINGS=all` additionally reports `[synth-publish-timing]` lines
for the publication substeps and one `[synth-publish]` row summary: old, staged,
retained, removed, inserted, inputs removed and inputs inserted. The existing
`callback-synthesis-publish` total remains available.

## Read behavior

Preserving unchanged row IDs exposed consumers that had relied on incidental
insertion order. Outgoing and incoming batch readers keep their existing
unordered default. Consumers that select a first winner, assign a first parent,
or cap a traversal explicitly request `{ ordered: true }`. The between-node
reader used by context recovery always orders its result. These ordered reads
put ordinary evidence before synthesized evidence for the same pair and kind,
independently of which rows a previous publication rewrote.

The implementation was measured against the actual historical `QueryBuilder`,
not only copied SQL. Unconditional sorting caused a Bun read slowdown. SQL
sorting, sorting within index groups and inlining comparators did not solve it,
so general batch reads do not pay for ordering they do not need. This is a
deliberate distinction between set/count consumers and order-sensitive graph
walks; a caller that needs deterministic winners opts in.

The decoder keeps the original indexed predicates and projects only the seven
public edge columns, using array rows when supported. Metadata is parsed once.
Impossible JSON prefixes return the same undefined value as the previous parser
without paying for an exception; valid JSON objects, arrays, strings, numbers,
booleans, null and JSON whitespace keep their previous decoding behavior.
Unexpected native values such as SQLite BLOBs retain the legacy parser's
runtime-specific coercion and fallback behavior.
Requested ordering sorts the decoded result in place: ordinary IDs use native
string comparison; supplementary Unicode takes a code-point path that preserves
SQLite's binary ordering. Older runtimes retain the object-row fallback. No
persistent read index is changed or dropped.

The consumer audit covers hierarchy and screen traversal caps, first-parent
selection, context recovery, route/layout ties, outline ownership, and capped
viewer evidence. Membership, count and set-union readers remain unordered.
The existing 500-ID chunking is retained; ordering is applied within each chunk.

The final read measurements are documented in the validation section below.

## Reproducible measurements

Build the engine separately, then run:

```bash
node scripts/benchmarks/measure-synthesis-publication.mjs --help
node scripts/benchmarks/measure-synthesis-publication.mjs \
  --nodes 20000 --base-edges 60000 --synth-edges 20000 \
  --files 2000 --iterations 3 --output /tmp/publication-results.json
```

The benchmark creates fresh temporary fixtures and never opens an existing
project index. It compares the former publisher with the actual built
`SynthesisStage`, both with and without a progress observer. Scenarios include
unchanged, one-percent changed and fully changed derived results and input sets.

For read comparisons, provide a separately built historical engine at
`654a4a0f757b40b504aebca94904471b8dd7d7bc` through `--baseline-dist`. Both
QueryBuilder implementations then read the same immutable generated fixture:

```bash
node scripts/benchmarks/measure-synthesis-publication.mjs \
  --nodes 5000 --base-edges 15000 --synth-edges 5000 --files 500 \
  --iterations 1 --changes 0 --modes baseline --malformed-every 0 \
  --baseline-dist /tmp/codegraph-baseline/dist \
  --keep --output /tmp/publication-read-fixture.json
node scripts/benchmarks/measure-synthesis-reads.mjs \
  --fixture-report /tmp/publication-read-fixture.json \
  --baseline-dist /tmp/codegraph-baseline/dist \
  --iterations 3 --output /tmp/publication-reads.json
```

Repeat with the supported Bun executable in place of `node`. Use
`--malformed-every 11` for the separate corrupt-metadata control. That default
distribution deliberately tests error handling and is not a production estimate.
The read harness requires an actual historical QueryBuilder so decoder/JIT
differences cannot be hidden behind a copied SQL-only baseline.

The publication harness records timings, changed-row counts, WAL bytes, logical
graph/input hashes, and read probes against a separate read-only connection.
Read cases include
ordinary single-node lookups, two 500-ID batches, selective kinds, and a large
fanout. Graph hashes include payloads and omit physical edge IDs. The benchmark
does not model production storage, cold I/O, valve contention, or the user's
20 GB database; its numbers cannot be extrapolated into a production speedup.

## Validation record

Validated on Linux on 2026-12-02, using Node 24.22.3 and Bun 1.4.5; both expose
SQLite 3.54.1. The [machine-readable record](../benchmarks/synthesis-publication-2026-12-02.json)
contains runtime/build hashes, timing samples, logical result hashes, query
plans, fixture parameters and qualifications.

### Publication

The final Node matrix passed all 27 cases: three repetitions of three change
percentages, each with historical replacement, differential publication, and
differential publication with a progress observer. The fixture contains 20,000
nodes, 60,000 ordinary edges, 20,000 synthesized edges and 2,000 files, and is
43,864,064 bytes before publication. Timings cover publication after staging,
including observer callbacks, but exclude terminal drawing and external
checkpoint contention.

| Changed synthesized edges | Former publication, median | Differential, no observer | Differential, progress observer | Former WAL | Differential WAL |
|---|---:|---:|---:|---:|---:|
| 0% | 697.25 ms | 60.46 ms | 76.81 ms | 23.55 MB | 0 MB |
| 1% | 582.15 ms | 70.49 ms | 84.43 ms | 23.52 MB | 2.73 MB |
| 100% | 475.72 ms | 420.62 ms | 382.58 ms | 22.74 MB | 23.34 MB |

MB in this table means 1,000,000 bytes. Variation between repetitions means the
observer is not inherently faster than the unobserved path in the fully changed
case. No-op publication has zero main-table mutations; it still copies the old
IDs into private temporary storage. At one percent changed, edge deletions drop
from 20,000 to 200, insertions from 19,933 to 133, and input-row mutations from
2,000 to 20. Exact logical edge payloads, ordinary rows and input sets match the
former publisher in every case.

The fully changed case writes about 2.6 percent more WAL. Differential publication
reduces writes most when results are unchanged or change sparsely; it does not
promise a smaller WAL for every workload. The fixture is roughly 44 MB and cannot
establish a production speedup or a whole-process RAM limit for a 20 GB index.

### Reads

Four paired comparisons use the actual historical QueryBuilder and the final
candidate, each against the same immutable database: Node and Bun, with separate
all-valid and deliberately malformed metadata fixtures. Each fixture has 5,000
nodes, 15,000 ordinary edges, 5,000 synthesized edges, 500 files, and 4,000
ordinary edges concentrated on two hubs. The figures below are medians of six
warm observations across three alternating paired repetitions. Each batch round
contains two requests of 500 IDs.

| All-valid metadata reader | Node: former → candidate | Bun: former → candidate |
|---|---:|---:|
| Default outgoing batch | 22.62 → 12.55 ms | 14.49 → 13.38 ms |
| Default incoming batch | 22.19 → 11.01 ms | 12.87 → 13.22 ms |
| Outgoing batch, calls only | 22.03 → 11.28 ms | 14.27 → 12.75 ms |
| Incoming batch, calls only | 19.69 → 11.34 ms | 14.50 → 13.63 ms |
| Between-node recovery | 110.95 → 105.09 ms | 118.24 → 118.69 ms |

Every default batch result set and every ordered control match. All six captured
statement shapes retain the original predicates, parameter counts and query-plan
details. Node's broad batches improve by approximately 42–54 percent across the
two fixtures. Bun's broad/default/calls results range from approximately 19
percent faster to 2.7 percent slower. There is no consistent material broad-batch
slowdown in these measurements, but not every individual probe is faster.

Small probes are noisy: one 129-row Bun contains probe changes from 1.11 to 1.63
ms on the malformed fixture, but from 1.40 to 0.89 ms on the all-valid fixture.
Unchanged reader controls also vary, roughly −20 to +19 percent on Bun. The
record keeps these results instead of selecting only improvements. Ordering at
the first-winner/capped consumers is a correctness cost paid explicitly; the
general batch API is not sorted unconditionally.

### Correctness and build checks

The final focused run passes **520 tests across 28 files**, with one existing
conditional test skipped because it requires a local index of the repository
itself. The generated fixture covering that API's cap behavior passes. The full
engine/viewer build and asset checks pass, including all 29 shipped grammars.

The added tests cover exact metadata/provenance and NULL changes, ordinary-edge
collisions, no-op write avoidance, sparse IDs above 2^32 and 2^40, atomic reader
visibility, ABORT/ROLLBACK failures, input dependencies, empty runs, honest
completion, object/array decoding, JSON values and SQLite BLOB compatibility.
Three real-SQLite consumer tests compare retained reversed row order with fresh
publication for a capped hierarchy, tied route/layout/outline choices, and a
screen-navigation diamond.

Bun additionally passes all nine publication cases and an independent ordered
read oracle, including staged overlay reads, ordinary evidence precedence,
Unicode, NULL/negative coordinates and BLOB compatibility. The ordered answers
are identical when differential publication retains an edge at ID 1 and full
replacement reinserts it at ID 1011.

The full regression gate passes: **172 projects and 171 file-size growth cases**
in 13.6 minutes. Graph hashes, indexing-time budgets, growth checks and named
definitions in answers match the existing expectations. The stored expectations
were not modified.

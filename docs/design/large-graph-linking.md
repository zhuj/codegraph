# Bounded dynamic-dispatch linking for very large mixed-language graphs

Status: proposal; no runtime behavior is changed by this document.

Date: 2026-12-02.

Audited source: [my/fixes-1.6.7 at fae7fc79](https://github.com/zhuj/codegraph/tree/fae7fc798b8d725608295fd75ede6dbef29ea15b).

Publication follow-up: [synthesized-edge publication](synthesis-publication.md)
implements bounded differential writes, publication progress and read-order
stability. The source findings below remain an audit of the pinned revision;
the broader staged-linking architecture remains a proposal.

## 1. Goal, constraints and evidence

The target workload is approximately 20 GB of SQLite data and 100 million
records across Java, Kotlin, Rust, Python, JavaScript, TypeScript and Go.
The user set a total linking memory budget of 8–16 GB and requested that file
counts per path help determine layers and work partitions. Numerical memory
examples below use GiB/MiB and are starting design budgets, not measured tuning.

The record count is not assumed to mean 100 million nodes. Node, edge, reference,
file and distinct-name counts have very different effects on the existing code.
The large database, its storage hardware and a slow-run trace were not available
for this inspection. This proposal therefore distinguishes:

- Source-confirmed allocation, query and scheduling behavior.
- Limited inspection results: 51 registered synthesis passes, 33 enabled for
  exactly the seven named languages, plus the two Go prerequisite passes.
- An empty-current-schema EXPLAIN experiment on SQLite 3.54.1. This identifies
  possible scan/sort shapes, not real selectivity, elapsed time or memory.
- Proposed algorithms and initial budgets, which require representative
  measurements before a speedup or 8 GB operating guarantee can be claimed.

The inspected local runtimes were Node 24.22.3 and Bun 1.4.5; both reported
SQLite 3.54.1. These are observations of the inspection environment, not of the
user's machine.

**Recommendation:** retain one logical graph and initially one primary SQLite
database. Schedule bounded source partitions using path counts and density;
extract reusable local facts; link through indexed module, type and channel
facts; stream outputs to disk; reduce them in the existing precedence order;
publish only completed work. Physical database sharding is a later decision.

Path counts answer **how much source to process together**. Imports, build
modules, types and explicit bridge contracts answer **which facts can interact**.
A path partition owns work and output; it does not make other paths invisible.

## 2. What the current code already does, and where it stops scaling

### 2.1 Complete result sets survive until the final merge

The [synthesis API and coordinator](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/callback-synthesizer.ts#L5407)
return a complete `Promise<Edge[]>` per pass. The coordinator retains completed
arrays in `passEdges` and later builds a global pair-deduplication set and
`merged` array. Go containment and implementation arrays remain referenced
until the final return.

The merge adds references to the existing Edge objects; it does not copy every
payload again. Worker transport is separate:
[resolver-worker.ts](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/resolver-worker.ts#L118)
posts a whole pass result, which introduces structured-clone and overlapping
lifetime costs.

The final registry-result insertion uses slices of 2,000 edges, improving
responsiveness and write behavior, but it begins after the pass results and
merged output have been accumulated. The Go prerequisite insertions happen
earlier, while their full arrays also remain retained. These write batches do
not bound producer, transport or deduplication memory. The worker scheduler
already limits execution to one pass per lane; unlimited concurrency is not
the problem.

### 2.2 Several inputs and caches are also graph-sized

[ReferenceResolver](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/index.ts#L762)
warms complete file-path and distinct-symbol-name sets. The yielding name reader
changes responsiveness, not the size of the retained set. Each active resolver
can own its own copy.

Other structures include full arrays cached by node kind, variable-length
candidate arrays cached by name, and deferred-reference queues accumulated
across batches. Default metadata LRUs have 5,000 entries; source text and
split-line LRUs each have 1,000 entries. Those are count bounds, not byte bounds.
A single cached name, file or kind can represent a very large value.

There are already streaming APIs such as `iterateNodesByKind`, and the packed
[SourceSlices cache](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/source-slices.ts)
has a 32 MiB / 128-entry bound. Preserve and extend these mechanisms.

Output streaming alone is insufficient while pass input maps remain unbounded.
Wrapping `await existingArrayReturningPass()` in a generator would still build
the entire array before the first yield.

### 2.3 Concrete pass-level opportunities

| Area | Current cost | Candidate improvement |
| --- | --- | --- |
| Go implicit interfaces | Language-wide type, method-closure, signature and posting maps | Persist narrow type/method facts; page candidate groups; retain the existing rarest-method posting algorithm |
| Go gRPC bridge | Loads methods for every Go struct before confirming generated stubs exist; scans structs for each stub | Discover stubs first, return early if absent, then retrieve candidates through required RPC-method postings |
| Go receiver attachment | Batches 256 methods but retrieves globally matching receiver names before filtering | Push exact language, receiver kinds and valid package-directory restrictions into ordered SQL |
| Interface dispatch | Repeated containment/node probes and repeated implementation method-name indexing | Batch-project required method facts and cache one ordered method index per active type within a byte budget |
| Kotlin closure collections | Retains complete channel lists before rejecting oversized groups; repeated array membership tests | Ordered set membership and a cap-plus-one saturation state where it preserves the current distinct-endpoint rule |
| JS event emitters | Retains all emit/listener sites before applying a distinct-endpoint guard | Spill grouped facts; preserve receiver matching and distinguish raw sites from distinct endpoints |
| Go function fields | Whole-language collections; count-limited masked-source/name caches | Byte-accounted source caches, packed line offsets and ordered disk-backed channel reduction |
| Registry literals | Repeated `names.includes` during unique-name collection | Set membership plus the existing ordered output array |
| Repeated source scanning | Several passes and `collectInputs` independently read broad file sets | Versioned per-file capability, declaration and wiring facts, including negative dependencies |

The detailed implementation sites are in
[callback-synthesizer.ts](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/callback-synthesizer.ts),
[event-emitter-synthesizer.ts](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/event-emitter-synthesizer.ts)
and [go-func-field-synthesizer.ts](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/go-func-field-synthesizer.ts).

Go interface matching already selects candidates through a rare required method;
it is not a naive interface-by-all-types Cartesian comparison. Move/bound that
state without removing its useful selectivity.

### 2.4 SQLite settings and adjacent query work are separate budgets

Ordinary [DatabaseConnection instances](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/db/index.ts#L50)
request `cache_size=-64000` (62.5 MiB), `temp_store=MEMORY` and a 256 MiB mmap
window. Resolver workers use raw read-only connections with
`cache_size=-32000` (31.25 MiB), without explicit temp/mmap settings.

[SynthesisStage](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/db/synthesis-stage.ts)
also uses a raw connection. It does not call the ordinary connection configurator
and does not explicitly choose cache, temp or mmap settings. Its effective
temporary-storage behavior must be measured for the runtime; it is inaccurate
to assume that it explicitly selects MEMORY.

Query workers can overlap linking. Query-only substring/fuzzy-name caches can
retain whole-name populations; they are not direct callback-linking caches.
They still belong in the total service memory budget. The substring index's
retained typed arrays alone require about 17 bytes per eligible node, before
strings and construction data; the unknown eligible-node count prevents using
this as a database-wide memory estimate.

The current parameter-flow adapter list contains **Ruby only**. Its broad
call-target and flow-history queries matter when Ruby is present or adapters
expand, but are not a priority bottleneck for the exact seven-language mix
specified here. This avoids attributing unrelated scans to the reported work.

### 2.5 Existing safeguards to retain

Reference resolution already uses a default 5,000-reference batch, double
buffering, 500-reference worker chunks and keyset pagination. Parse/store
queues have count bounds, and parsing is drained before full-index resolution.
Do not sum their maximum allocations as though all phases always overlap.

Worker sizing already considers cgroup headroom. However, the resolver estimate
saturates at 1.5 GiB per worker, explicit worker settings can bypass automatic
sizing, and the worker's young-generation limit is not a total memory ceiling.
These are useful heuristics, not a contract for this much larger graph.

## 3. Build the path inventory first

### 3.1 Use the files table, not the complete edge graph

The [files schema](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/db/schema.sql#L67)
already stores `path`, `language`, `size`, `node_count` and `generated`.
[getFilesPage](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/db/queries.ts#L4834)
provides the keyset pattern needed for a narrow inventory stream:

```sql
-- First page has no WHERE clause.
SELECT path, language, size, node_count, generated
FROM files
WHERE path > :last_path
ORDER BY path
LIMIT :page_size;
```

Use separate first/subsequent statements, as the existing reader does. Avoid
OFFSET pagination and a large nullable-parameter OR predicate.

Feed the path-ordered stream into a directory-ancestor stack. Emit completed
directory summaries to disk as the prefix changes. This keeps the rollup's
resident state proportional to the page and path depth rather than every file
and directory. Track both direct-child files and recursive descendant files.

For an individual subtree, reuse the existing indexed prefix-range convention:

```sql
SELECT language,
       COUNT(*) AS file_count,
       SUM(size) AS source_bytes,
       SUM(node_count) AS stored_nodes
FROM files
WHERE path >= :prefix_lower AND path < :prefix_upper
GROUP BY language;
```

Bounds use normalized stored paths and the same binary prefix convention as
`hasFilesUnder`: for a directory with no trailing slash, the lower bound is
`directory + '/'` and the upper bound is `directory + '0'`. The root is handled
separately. Do not issue this query anew for every node of a recursive planner
when one streamed rollup suffices.

These are **indexed file counts**. Keep them distinct from scanner-eligible,
excluded, oversized or unreadable files. Unknown node counts should remain
unknown in planning, with a conservative estimate, rather than become proof of
zero work. Bind inventory statistics to the same graph/configuration generation
as the linking run.

### 3.2 Persist useful scheduling statistics

A proposed directory/partition summary records:

| Statistic | Purpose |
| --- | --- |
| Direct and recursive file count | First subdivision and progress measure |
| File counts by language | Avoid unrelated file scans and form language-family jobs |
| Source bytes and stored node count | Detect dense/generated inputs |
| Generated-file and unknown-stat counts | Conservative admission and skew handling |
| Declaration/wiring facts by pass | Skip a pass only when its inputs are proven absent |
| Reference and candidate counts | Improve estimates after initial observations |
| Measured peak working bytes and elapsed time | Calibrate later work units |
| Incoming/outgoing dependency counts | Schedule related work and incremental propagation |
| Largest symbol/channel fanout | Isolate groups that defeat average-based sizing |

Do not compute every field with repeated counts over the 100 million records.
Initially use the existing file metadata; maintain richer counters when
extraction/fact production already visits those records.

Capability flags must be conservative. An unknown file is eligible for the old
scanner until absence is proven. A file that currently emits no edge can still
be an input whose later change alters another file's edges.

### 3.3 Adaptive splitting and coalescing

Use actual module/build identities as the outer semantic label, then subdivide
their source paths for execution:

1. Start with the semantic unit's directory prefixes and inventory totals.
2. Keep a unit when both its file-count target and predicted working bytes fit.
3. Split oversized prefixes at child directories.
4. Coalesce small neighboring units only when their language/build environment
   and scheduling requirements are compatible.
5. For a huge flat directory, page stable file-key ranges; there need not be a
   useful child directory.
6. For an oversized single file, use bounded symbol/fact/candidate ranges when
   the algorithm permits it. A directory threshold cannot solve that case.
7. Isolate a high-fanout contract/channel into a spillable group even if its
   source path is small.

Initial experiments can start around **1,000 files per task at 8 GiB** and
**2,000 at 16 GiB**, but measured bytes are the admission authority. These are
tuning seeds, not correctness limits or proven optimal sizes.

For example, a 12,000-file subtree might become roughly twelve source jobs;
a 300-file generated subtree can need more subdivision than that count suggests;
a flat 50,000-file tree can become ordered ranges. These are hypothetical
examples, not observations of the user's inventory.

Use split/merge hysteresis so ordinary edits do not continually repartition a
workspace. Persist partition identities and coverage. Every eligible source
belongs to exactly one producer ownership range for a given pass/run.

File counts size work. Strong declared imports, inheritance and build
dependencies determine layer ordering. Do not infer a semantic layer merely
because one directory contains fewer files.

### 3.4 Avoid the existing expensive module aggregation as planner input

[aggregateModuleGraph](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/db/queries.ts#L3839)
groups by module pair, edge kind **and symbol-name pair**, then materializes the
groups before JavaScript folding/top-pair selection. Its intermediate result is
not bounded by the number of module pairs.

Build a separate compact dependency summary without symbol-pair detail. Fetch
example symbol pairs only for a requested link. Preserve the existing distinction
between declared dependencies and uncertain bare-name matches: common names such
as `run` and `get` should not create the layer structure.

## 4. Proposed linking pipeline

This is a target execution design. The implementation sequence in section 10
introduces it gradually without immediately changing existing pass semantics.

```mermaid
flowchart TD
    I["Path inventory and budgets"] --> F["File-local facts"]
    F --> X["Indexed boundary facts"]
    X --> M["Module and package joins"]
    M --> T["Type and language-family joins"]
    X --> B["Explicit bridge and channel joins"]
    T --> R["Ordered candidate reduction"]
    B --> R
    R --> P["Completed generation publication"]
```

| Stage | Work and output | Working-set boundary |
| --- | --- | --- |
| 0. Inventory | Stream file/path statistics, module identities and conservative capabilities | One page plus directory stack |
| 1. Inner-file facts | Read source once; extract declarations, receiver bindings, callback sites, registrations, exports and dependency facts | One admitted file/source-range job |
| 2. Inner-module/package joins | Bind imports, package-local receivers, contained methods, exact local registrations and module exports | Source partition plus indexed external lookups |
| 3. Cross-module type contracts | Build/consume implementations, overrides, trait relationships, inherited/promoted methods and qualified candidate postings | Contract/type/component group with disk-backed frontier |
| 4. Language-family dispatch | Apply existing JVM, Go, Rust, JS/TS or Python-specific matching using completed prerequisites | Paged candidate group, not the full language |
| 5. Explicit inter-language joins | Match only existing supported bridge, route, event or binding evidence | Contract key and paged endpoint groups |
| 6. Ordered reduction | Preserve pass and within-pass precedence, fanout policy, mock rules and metadata | Bounded merge buffers plus on-disk duplicate state |
| 7. Publish and invalidate | Publish a complete derived result, retain dependency ownership and schedule affected future work | Bounded writer batches and explicit publication barrier |

Stages 3 and 4 can be interleaved where a language requires a fixed point.
A strongly connected component is a dependency unit, not permission to load all
of its symbols. Large components use disk worklists and incremental frontier
pages. Stop only when no new relevant facts remain, while preserving each
language's ambiguity rules.

The pipeline should not prematurely finalize a local heuristic before its
required provider universe is known. Local fact extraction is always useful;
local final resolution is safe only when the existing resolution rules make it
decisive.

### Language-specific boundaries

| Language/family | Useful unit | Relationships that must stay visible outside the path |
| --- | --- | --- |
| Java/Kotlin | Maven/Gradle module or build target, package and source-set identity | Inheritance, default/interface methods, overloads and supported Java–Kotlin matches; Kotlin expect/actual relationships |
| Go | Module, package directory and package/build identity | Exported structural interface satisfaction across packages; embedded method sets and generated service relationships |
| Rust | Cargo workspace member/crate, module and configuration identity | Trait/impl/type identities and re-exports across modules/crates; supported frontend/native bridges |
| Python | Import root/package and namespace-package membership | Imported/re-exported values, registrations and supported task/event wiring; namespace packages can span paths |
| JavaScript/TypeScript | Workspace package, tsconfig/project-reference scope and module | Path aliases, barrels/re-exports, registrations, UI/framework flows and explicit native bridges |

Build configuration is part of identity. Where CodeGraph does not model a build
variant precisely, retain the current conservative behavior rather than invent
a restriction that silently removes candidates.

Go public interfaces cannot be isolated by package or import adjacency alone.
Only language rules such as package-qualified private method identity justify
that narrowing. Java and Kotlin are not isolated target universes.

The cross-language stage means existing evidence-backed relationships, such as
supported Tauri or React Native seams. It does not add general same-name
cross-language dispatch or promise a new cross-language gRPC analyzer.

## 5. Preserve the current semantic barriers

### 5.1 Go prerequisites and shared read snapshots

Today the required order is:

1. Produce and persist cross-file Go method containment.
2. Produce and persist Go implicit implementation edges.
3. Run independent synthesis passes against that completed prerequisite view.

Independent pass outputs are currently invisible to one another until merge.
Preserve that snapshot when introducing output streaming. Do not insert partial
independent-pass results into the database view that later producers read.

A first implementation should keep one ordered producer per existing pass and
parallelize only independent passes under memory credits. Within-pass path
parallelism comes after its facts and policy reductions have been separated.

Preserve the surrounding full-index sequence too: reference resolution including
callback synthesis, chained conformance resolution, deferred `this`-member
resolution, then parameter flow. The proposed stages do not authorize moving
those postpasses ahead of facts they currently require.

### 5.2 Deterministic duplicate and cap handling

The final callback merge uses **(source, target)** as its duplicate key, without
kind. Registry order wins; within a pass, encounter order wins. Metadata and
provenance come from that first candidate. The mock-target test occurs after
marking the pair seen. Go prerequisite output is handled separately.

Database/stage uniqueness is a different rule:
`(source, target, kind, IFNULL(line,-1), IFNULL(col,-1))`.

The spool therefore carries pass rank and the existing serial emission ordinal.
The initial reducer reads pass spools in that order and stores seen pairs on
disk. A later parallel reducer may select the same ordered winner by key, but
must reproduce filter placement and pass-local dedup/cap accounting.

Do not use arrival order, directory completion order or the database uniqueness
key as substitutes. Do not reset a fanout budget for every partition.

Current caps have different scopes. Go gRPC's counter resets per stub/candidate
pair. Go function-field selection first coalesces targets and orders production
before test wiring. Event emitters count distinct endpoints, not raw sites.
A nominal constant of 40 is not a bound on a pass's total output.

### 5.3 Inheritance is not a generic union

Go promoted methods depend on shallowest depth and path multiplicity; two
providers at the same shallow depth are ambiguous. Interface providers are not
automatically concrete implementations. A plain transitive set union or generic
SCC summary would lose these distinctions.

Type summaries must retain the evidence the existing matcher consumes:
qualified/private keys, static/instance distinctions, signature/arity
uncertainty, embedding depth, multiplicity and direct-versus-promoted preference.
This is a performance refactor first, not a new dispatch inference model.

## 6. Bounded transport, caches and job admission

### 6.1 Producer-to-spool protocol

Replace full result messages with a protocol containing:

- Run, base-generation and pass identifiers.
- Source-owner partition and stable cursor/ordinal.
- A bounded batch of projected facts or candidate edges.
- Encoded byte count and conservative decoded-memory reservation.
- An acknowledgement after persistence and release of the batch.
- Completion, cancellation and resumable failure states.

A starting batch policy is **2,000 rows or 2 MiB encoded, whichever comes first**,
with at most two credited batches per active producer. Measure object and
serialization overhead; encoded bytes are not the same as heap bytes. Oversized
individual records need a dedicated streaming path, not a silent drop.

Acquire credits before materializing or serializing the next batch. Reserve
the simultaneous producer, transport and consumer representations; release
credits only after their associated buffers are no longer retained. An
acknowledgement must certify that release, not merely receipt of the message.

Keep the scheduler queue as small task descriptors and cursors. Do not queue
all files' contents, all target nodes or complete result arrays.

The first implementation can use one append-only spool per pass and a dedicated
SQLite reduction database. Keep spools on real disk-backed storage; a tmpfs
would charge their data to the memory budget. Benchmark ordered spill/merge
against indexed inserts before selecting the final format.

A completed pass returns a spool descriptor and counts. Release Go prerequisite
arrays after insertion, retaining counts. A stronger version streams those
prerequisites too, with the existing barriers intact.

### 6.2 Bound inputs as well as outputs

Replace variable-value, entry-count-only caches with weighted byte budgets.
Account for source strings, split-line arrays, Node arrays, method maps and
parsed-site objects. Very large entries bypass caching or use a spillable
representation.

Avoid a complete known-name Set in every worker. Options are indexed membership
queries with bounded caches or a shared bounded negative filter followed by
authoritative lookup for possible matches. Such a filter may add false-positive
work, but must never exclude a real name through a false negative.

Use projected symbol outlines instead of full Node payloads where the algorithm
does not require signatures/metadata. Load expensive fields only for candidates
that survive earlier exact tests.

A small input batch is not an output bound: a few files or common names can
match millions of rows. Give node, reference and inheritance readers output
paging and a high-degree continuation cursor.

Connection recycling and cooperative yielding are useful, but do not by
themselves free retained resolver caches or impose a resident-memory ceiling.

### 6.3 Initial total-memory budgets

The following is a proposed allocation envelope, not independently additive
heap flags. One admission controller must own the totals.

| Component | 8 GiB profile | 16 GiB profile |
| --- | ---: | ---: |
| Coordinator and compact metadata | 0.75 GiB | 1.0 GiB |
| Admitted worker transient data | 2.0 GiB, initially up to 2 workers | 5.0 GiB, initially up to 4 workers |
| All source/fact/SQLite page caches combined | 0.75 GiB | 1.5 GiB |
| Output transport and reducer buffers | 0.5 GiB | 0.75 GiB |
| Runtime, allocator and estimation reserve | 1.0 GiB | 1.75 GiB |
| File-cache/reclaim and pressure headroom | 3.0 GiB | 6.0 GiB |
| Total envelope | 8.0 GiB | 16.0 GiB |

Start heavy jobs conservatively: one at a time when their measured footprint
requires it, even if the worker-count maximum is higher. Split or spill a job
that cannot fit. Do not run two language-wide legacy passes merely because
there are two available cores.

The task estimator can use calibrated coefficients:

```text
predicted working bytes =
  fixed task cost
  + node coefficient × relevant nodes
  + reference coefficient × relevant references
  + source coefficient × source bytes
  + boundary coefficient × external facts
  + skew reserve for the largest candidate/channel group
```

File count is the initial predictor; measured density replaces it as evidence
accumulates. The controller reserves estimated bytes before admission and
adjusts reservations from actual consumption.

For Linux measurement, use the common job cgroup's memory.current and memory.peak
when available as the aggregate measurements; they already include descendant
cgroups. Inspect memory.stat and memory.events for pressure and composition.
Child counters, process RSS and worker heap/cache counters are attribution
views, not extra amounts to add to that total. Worker threads share process
RSS; summing the same RSS once per thread would also overcount.

Begin evaluating admission slowdown near 6/12 GiB total usage, with a kernel
memory.high backstop around 7/14 GiB and memory.max at the selected 8/16 GiB
envelope. These are experimental thresholds. Reclaimable file cache and actual
pressure must be distinguished from anonymous growth. The normal control path
is backpressure/spill, not an OOM kill.

Include overlapping daemon/query work in the same accounting or reserve a
separate explicit allowance. At 8 GiB, initially keep only one query worker
active during heavy linking. Worker-count overrides should remain subordinate
to an explicitly requested total budget.

## 7. SQLite reads, indexes and publication

### 7.1 SQL should restrict the working set before JavaScript sees it

Push proven language, type, package and source-owner predicates into SQL.
Use keyset cursors that match the intended ordering and indexes. Do not fetch
all globally matching names and filter afterward where the narrower predicate
is already semantically valid.

Existing source/kind and target/kind edge indexes are valuable. Candidate
indexes should be selected from real query plans and distributions, for example
a scoped receiver/method fact index rather than a collection of large duplicate
indexes on every graph row.

A proposed narrow fact design might include:

```text
file_inventory(generation, path, language, semantic_unit, partition, counts...)
method_fact(generation, owner_type, method_key, signature_key, node_id, ordinal...)
type_relation(generation, source_type, target_type, relation, evidence...)
dispatch_site(generation, pass, source_owner, channel_key, source_node, ordinal...)
provider_fact(generation, pass, contract_key, target_node, evidence...)
candidate_edge(run, pass_rank, ordinal, source, target, payload...)
input_dependency(run_or_generation, owner, file_or_contract_key, dependency_kind...)
```

These are proposed internal tables, not existing schema or configuration.
Indexes and projections should support their actual producer/join paths.
Internal integer handles can reduce transport and repeated ID text, but any
rowid-based handle is only valid under a pinned immutable base snapshot; durable
handles require explicit lifecycle rules.

Canonical source order matters. The override reader is kind-major, then ordered
by file/start-line/ID. A language/kind index does not automatically give the same
order for a multi-kind scan. Preserve ordering or explicitly merge ordered
substreams.

### 7.2 Control all connection roles explicitly

Use measured per-role page-cache budgets and disk-backed temporary operations
for potentially large sorts/stages. Set temp policy before creating temporary
objects, and verify the effective policy/runtime compile options.

A page-cache suggestion does not cap all SQLite memory. mmap address space is
not an equal allocation of private RAM; mapped resident pages and page-cache
pressure still matter to the Linux total. Setting a connection-local PRAGMA in
an external sqlite shell does not configure CodeGraph's worker connections.

The proposal does not require a blanket increase in cache sizes or a global
hard-heap setting. More cache per worker can displace the shared working set.
Recheck representative EXPLAIN plans for unbounded sorts/materializations and
use supported planner-statistics maintenance after schema/index changes.

SQLite permits one writer per database in WAL mode. Parallel workers should
read and compute while a bounded writer/reducer persists results. Extra
concurrent writers to the same database are not the intended speed mechanism.

### 7.3 Computation staging and publication are different problems

Current SynthesisStage hides old synthesized edges, stages new ones, then
deletes/reinserts the whole synthesized set in one BEGIN IMMEDIATE transaction.
Statement chunks yield, but cannot checkpoint away that transaction's
uncommitted WAL. Restricting computation to one directory without changing
publication would delete untouched directories' synthesized output.

Use two implementation levels:

**Compatibility level:** bounded producers and a disk-backed stage, followed by
the existing atomic replacement. This reduces heap exposure while retaining the
current global publication contract. It does not solve the large publication
transaction or all write amplification.

**Scalable publication level:** explicit pass/partition/run ownership, completed
derived generations and a query-visible generation/manifest. Build pending rows
in bounded transactions, validate completion, switch visibility with a small
atomic operation, then retire old derived rows in bounded batches after readers
no longer need them.

The second level requires actual query/storage integration. It is not achieved
by committing every 2,000 existing DELETE/INSERT operations, renaming a table,
or relying on uncoordinated sidecar files.

Versioned derived rows need a storage identity that includes their generation or
partition version. The current global edge-identity constraint cannot hold
identical edges from two generations at once; use a separate versioned derived
representation or deliberately revise that constraint and all affected readers.
Each reader must pin one compatible manifest/base generation across its related
statements so one tool request cannot mix generations.

Pin the input base revision for a run under the existing writer coordination.
Before activation, verify file/config/scope and base-generation compatibility.
Versioned derived edges alone do not create a full historical snapshot of
mutable base nodes. For concurrent base changes, either retain the writer
barrier, version the corresponding base data, or invalidate/restart affected
work with an explicit pending state. Never advertise an old derived generation
as complete for a newer incompatible base.

A partition manifest must cover the entire active derived result: unchanged
partition versions plus newly completed versions. Dependency-related updates
must switch together when their consistency contract requires it. Prefer a
whole-generation visibility switch first; optimize scoped activation only after
its cross-partition dependencies are proven.

Spilling trades RAM for disk. Measure candidate bytes, duplicate ratio, index
overhead, retained old generations and WAL. Reserve sufficient scratch space
from those measurements; a 20 GB base database does not imply a fixed 20 GB
temporary-space requirement.

## 8. Incremental linking should propagate changed facts

A future sync should update changed file facts, compare their exported/boundary
summaries, and enqueue only affected contracts and source owners. An unchanged
boundary digest can stop propagation only when all relevant positive and
negative dependency facts are unchanged; a changed one reopens its dependents.

Preserve and extend current invalidation mechanisms:

- File-plus-name pairs, so moves are visible even when names do not change.
- Re-export/import and workspace/build-configuration changes.
- Both edge endpoints and a third file's registeredAt wiring site.
- Synthesis inputs that produced no edge.
- Absent provider, name, module or channel lookups, keyed by their semantic
  lookup/predicate and provider-universe generation. Adding a new provider may
  change a formerly empty result without touching any previously read file.
- Type/method-set and interface-posting changes, including cross-package Go
  structural satisfaction.
- Channel membership and ambiguity changes.
- Conservative fallback when dependency information is incomplete.

Keep dependency facts on disk. A single global JavaScript reverse-dependency
map would recreate the memory problem. For cyclic propagation, retain a bounded
worklist and versioned frontier; a large SCC is not loaded as one object graph.

Invalidate negative lookup subscriptions when matching providers are inserted or
deleted, or when roots/configuration change their visible universe. If a precise
subscription cannot be represented, conservatively reopen the affected semantic
unit or pass. Existing input-file tracking alone cannot cover a future file that
did not exist when the lookup ran. Failed or incomplete discovery is unknown,
not proven absence.

An overloaded, oversized or ambiguous group may become eligible after a
deletion. Saturation optimizations must retain enough counts/input dependencies
to re-evaluate it. Merely keeping the old selected edges cannot do that.

Partition IDs are scheduling metadata. Moving a file, changing a semantic root
or changing the partition plan must invalidate old ownership and create new
ownership without leaving duplicates or erasing unrelated output.

## 9. Failure, progress and completeness

At present a worker-failed synthesis pass can be skipped above 1.5 million
nodes, and outer synthesis handling is best-effort. The index process can
therefore finish with links from that pass absent.

A stricter memory limit must not turn more such failures into apparently
complete graphs. Proposed run states include pending, running, spilling,
waiting-for-memory, reducing, publishing, completed and incomplete-with-reason.
Persist completion and a resumable cursor per work owner.

On pressure: stop admission, persist a bounded chunk, release caches, split an
eligible task or resume later. On disk exhaustion/cancellation: leave an
unpublished incomplete generation and the last compatible completed result.
Resume validates input fingerprints; do not reuse partially written work from
an incompatible graph/configuration.

Use existing bounded progress transport. Report path/file counts, fact rows,
candidate/winner counts, spool size, active workers and pressure state. File
counts give honest completion counts but are not a reliable ETA for skewed
files. Once timing exists, estimate remaining cost by pass and observed density.

## 10. Recommended delivery sequence

| Batch | Deliverable | Acceptance evidence |
| --- | --- | --- |
| A. Inventory and observability | Narrow file inventory/rollups; per-pass rows/bytes/peak memory; total-budget accounting; read-only partition plan | Inventory agrees with indexed files; bounded planner memory; no changed graph |
| B. Bound production and merge | Ordered streamed producers, byte credits, disk spool/reducer, immediate release of Go prerequisite outputs | Same ordered winners/metadata; forced-spill runs; interrupted stage not published |
| C. Bound input state and narrow hotspots | Byte LRUs, paged high-degree/name/kind queries, deferred-ref spill, scoped receiver lookup, gRPC candidate postings, ordered registry sets | No graph/cap/order changes; aggregate memory plateau; representative before/after profiles |
| D. Reusable facts and path jobs | Versioned per-file facts; adaptive splitting/coalescing; module/family/bridge jobs | Same outputs under different partition sizes; cross-path and cross-language fixtures |
| E. Incremental generations | Dependency ownership, complete-generation visibility, bounded cleanup and resumable invalidation | Correct edits/moves/deletes/manifests; crash and reader-consistency tests |
| F. Remaining storage work | Targeted indexes, possible internal integer keys; consider physical shards only if still justified | Measured reduction of remaining I/O/wall time with migration/query parity |

A read-only planner can arrive early, but it should not immediately execute a
directory-restricted version of every existing pass. Bounded producers and
correct ownership/reduction must precede general within-pass partitioning.

Small local improvements can be delivered inside Batch C independently, with
their own measurements and equivalence checks. Correcting existing cap semantics
or adding new inference belongs in separate behavior changes.

## 11. Measurement and validation

### Establish the actual baseline

Record table counts and size distribution once, relevant indexes/query plans,
source files by path/language, per-pass timing and row counts, output candidates
versus winners, and representative name/channel/type fanout.

`CODEGRAPH_SYNTH_TIMINGS=all` already reports pass/stage timing for a normal
index/sync operation. `CODEGRAPH_RESOLVE_PROFILE=1` adds per-outcome reference
timing; `=2` additionally attributes time to resolver strategies. The existing
fresh-fixture benchmark harness can provide controlled measurements. It
deliberately refuses an existing fixture index and is not a command to point at
the only large production checkout.

Run timed work on a preserved snapshot/fixture with the intended Node/Bun
runtime. Record cold and warm runs separately and repeat them. Do not use a tiny
synthetic SQL plan as the predicted speedup of the 20 GB workload.

Collect total cgroup memory, process resident memory, worker heap/cache sizes,
CPU, I/O, major faults, pressure, WAL and temporary-disk peaks, queue bytes,
spill volume and per-stage completion. Main-thread heapUsed alone misses other
isolates, native SQLite memory and shared I/O pressure.

### Validate the scale dimensions that matter

| Dimension | Required cases |
| --- | --- |
| Corpus shape | Many small files, dense generated files, deep tree, huge flat directory, imbalanced language sizes |
| Graph shape | Common names, high-degree types, many implementers, sparse useful candidates, cyclic dependencies |
| Go | Cross-file methods, exported/private interface keys, deep/ambiguous promotion, generated gRPC, direct/copied function fields |
| JVM | Java/Kotlin across paths and source sets, overloads, inherited/default methods |
| Dynamic channels | Many sites on one endpoint, many receivers, saturation followed by deletion, third-file registration |
| Ordering | Duplicate pairs across passes, pass-local cap competition, mock/test behavior and metadata precedence |
| Resources | 8/16 GiB envelopes, one/two/four workers, tiny forced-spill budgets, overlapping query activity |
| Lifecycle | Cancel/restart, worker failure, disk-full stage, config/scope change, publication interruption |

Compare the complete logical graph: endpoints, kinds, call-site data, provenance,
metadata and the exact capped winners. On very large results use streamed
canonical records, external sorting/digests and targeted mismatch extraction;
do not load both complete graphs into JavaScript to compare them.

Use graph sizes such as 1M, 10M, 30M and 100M records where representative
fixtures are available. The resident-memory curve should plateau with the
admitted working set rather than rise with accumulated completed output.
Output disk volume and total elapsed work still grow with legitimate result
cardinality.

A runtime cannot emit 100 million valid edges in time independent of that output.
The optimization objective is fewer redundant scans/candidate pairs, more local
I/O, bounded memory and less repeated work on sync. No fixed speed multiplier is
claimed before measuring the real baseline.

Retain the existing regression gate and large-file correctness coverage.
Those tests are necessary but do not prove bounded memory for many millions of
files/edges. Add the partition, skew and lifecycle cases above; do not change
expected graphs merely to make the optimized implementation pass.

## 12. Useful immediate controls and their limits

The existing `CODEGRAPH_RESOLVE_WORKERS` override can be used conservatively
during an observed workload (for example one or two workers under an 8 GiB
ceiling). It is a concurrency control, not a total-memory guarantee, and the
explicit override currently bypasses normal automatic sizing.

It controls the resolver pool and synthesis that reuses that pool. It does not
parallelize the current sequential `refreshSynthesis` path or limit the separate
MCP query pool, which has its own `CODEGRAPH_QUERY_POOL_SIZE` control.

`CODEGRAPH_SYNTH_MIN_INTERVAL_MS` can reduce repeated whole-graph synthesis
during frequent syncs. It delays/coalesces work; it does not make one pass
bounded or cheaper. WAL valve settings govern checkpoint/backpressure behavior,
not JavaScript memory or the uncommitted portion of one publication transaction.

Do not present new linking-memory/partition settings as available today.
All new policy controls and tables in this proposal require implementation.

## 13. Sources and inspection limits

### Repository sources

All code links above are pinned to fae7fc79. Additional relevant files:

- [Resolver pool and sizing](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/resolver-pool.ts)
- [Linux/system memory accounting](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/memory-budget.ts)
- [Graph queries and inventory](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/db/queries.ts)
- [Parameter-flow adapter gating](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/resolution/parameter-flow.ts#L144)
- [MCP query pool](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/src/mcp/query-pool.ts)
- [Existing performance methodology](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/docs/design/large-file-performance.md)
- [Fresh-fixture measurement harness](https://github.com/zhuj/codegraph/blob/fae7fc798b8d725608295fd75ede6dbef29ea15b/scripts/benchmarks/measure-index.cjs)

### Primary platform documentation

- [SQLite PRAGMAs](https://www.sqlite.org/pragma.html): cache suggestions,
  connection temp/mmap behavior and their limits.
- [SQLite temporary files](https://www.sqlite.org/tempfiles.html): temporary
  tables, sorting and runtime/compile-time backing choices.
- [SQLite WAL](https://www.sqlite.org/wal.html): one writer, reader/checkpoint
  interactions and large-transaction WAL growth.
- [SQLite query planning](https://www.sqlite.org/queryplanner.html) and
  [EXPLAIN QUERY PLAN](https://www.sqlite.org/eqp.html): index/order selection and
  materialization/sorting diagnosis.
- [SQLite row values](https://www.sqlite.org/rowvalue.html): keyset pagination
  versus growing OFFSET work.
- [SQLite ANALYZE guidance](https://www.sqlite.org/lang_analyze.html): supported
  planner-statistics maintenance, including PRAGMA optimize.
- [Linux cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html):
  whole-group accounting, memory.high throttling and memory.max backstop.
- [Node 24 worker documentation](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html):
  structured cloning and JS-engine resource limits, which exclude external
  allocations and do not guarantee process-wide OOM protection.

No speedup, production-memory measurement or successful 100M-record run is
reported by this proposal. Its next concrete implementation is the inventory,
instrumentation and bounded producer/reducer foundation, followed by measured
input-state and path-partition work.

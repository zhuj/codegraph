---
id: nested-workspace-registration
name: nested-workspace-registration
title: Nested workspace registration and CLI configuration
description: "Record and refine the requested new scenario: initialize a root with selected directories or no scan roots; register a deeply nested directory in the nearest CodeGraph workspace and reindex only newly enrolled scope; manage all supported workspace settings via CLI; give MCP the same nearest-ancestor routing and explicit registration/init behavior."
createdAt: 2026-11-27T22:27:01.019Z
updatedAt: 2026-11-28T00:05:23.672Z
retiredAt: null
tags: {}
metadata: {}
outcome: "Record and refine the requested new scenario: initialize a root with selected directories or no scan roots; register a deeply nested directory in the nearest CodeGraph workspace and reindex only newly enrolled scope; manage all supported workspace settings via CLI; give MCP the same nearest-ancestor routing and explicit registration/init behavior."
acceptance:
  - Capture the requested CLI and MCP flows with testable acceptance examples and preserve current root-selection and full rebuild behavior outside the new scenario.
status: completed
nextAction: Restore only the local workspace setting if the user approves; feature changes are available for review on the branch.
blockers: []
verification:
  state: passed
  note: Linux Node 22 settled focused verification, not full-suite or cross-platform.
  testResult: 380 tests passed, 1 skipped, 23 suites; tsc --noEmit and git diff --check passed.
  recordedAt: 2026-11-28T00:05:23.672Z
checkpoints:
  - id: 7abefeec-0881-4326-bda0-e98c0352126a
    note: Recorded the new CLI and MCP scenario separately from the in-progress indexing performance changes. No implementation or API contract approved here beyond the user requirements.
    recordedAt: 2026-11-27T22:27:26.528Z
    verificationState: pending
  - id: 0d523002-b425-4e4a-941f-576dcb20dd2c
    note: User requested implementation with CLI/MCP parity. Separate code writers dispatched with one shared registration engine.
    recordedAt: 2026-11-27T22:55:58.935Z
    verificationState: pending
  - id: 79dbbe24-cffe-4d49-aa86-bb39b6d1239a
    note: Reconciled config, shared enrollment and MCP lanes; repaired review findings on rebuild locking, unverified child scope and mismatched MCP read/write workspaces. Integrated verification rerun is in progress.
    recordedAt: 2026-11-28T00:02:37.481Z
    verificationState: pending
    evidence: "CLI lock failure reproduced before fix; engine focused 20 and MCP focused 11 after fixes. Settled scratch: .tmp/nested-workspace-final.THTpzD. Local test config incident was reported separately and recovery awaits user confirmation."
  - id: bfcc41b7-ae30-4b6b-beee-957735f0cfbb
    note: Settled end-to-end evidence recorded; no source changes since verification.
    recordedAt: 2026-11-28T00:05:23.672Z
    verificationState: passed
    verification:
      state: passed
      note: Linux Node 22 settled focused verification, not full-suite or cross-platform.
      testResult: 380 tests passed, 1 skipped, 23 suites; tsc --noEmit and git diff --check passed.
      recordedAt: 2026-11-28T00:05:23.672Z
    testResult: 380 tests passed, 1 skipped, 23 suites; tsc --noEmit and git diff --check passed.
relations:
  parent: null
  dependsOn: []
---
## Requested behavior

1. From a workspace root, CLI init accepts explicit scan roots or a deliberately empty allowed root list (for example, --empty-allowed-paths). Both modes create the index and leave an editable workspace config.
2. From an arbitrarily deep descendant, CLI init and/or index selects the nearest ancestor workspace, enrolls that descendant as a workspace-relative allowed root, and indexes only newly covered scope. It does not create a child database or reparse unrelated already indexed files.
3. A codegraph config command group displays and supports add/remove/set operations across all supported workspace settings: scan roots, exclusions, inclusions, ignored-file overrides, priorities, extension mappings and background values. Commands distinguish empty from unset/default; reject invalid values before replacing the config. Exact names and output are proposals, not yet fixed.
4. An MCP request from a deeply nested start directory also resolves to the nearest ancestor containing .codegraph. A register/init operation enrolls the nested project there, with the same newly covered scope and validation as CLI. Behavior of the MCP protocol handshake itself remains to be confirmed.

## Examples and proposed compatibility boundaries

- Initialize /workspace with packages/a and packages/b selected: one root database, no symbols from unselected sibling packages. Initialize with an explicit empty selection: a valid empty database and directories: [] rather than implicit dot. No large scan should be needed just to establish an empty workspace.
- Given root selection [], run init or index from /workspace/packages/team/service/api: update the root config to include packages/team/service/api and index that subtree. Repeat: no duplicate entry or redundant parse. Enroll another disjoint subtree: preserve previously indexed rows and link new and old symbols. Under an already selected ancestor (including default dot), enrollment is a no-op; never narrow scope implicitly.
- Run ordinary index from the workspace root: preserve current documented full-rebuild behavior. Keep explicit target-path behavior distinct so intentional new child workspaces remain possible; if a child has its own marker, the closest marker wins.
- CLI config can show stored values and resolved defaults, replace or clear a selection, add/remove one list value and address typed mapping/scalar settings such as extensions and background.intervalSeconds. Preserve unrelated settings; invalid input or an outside-workspace path must not partially update configuration or start indexing.
- MCP connection/query from nested directory uses parent index without a nested database. The explicit enrollment path (if selected) uses the same descendant validation, ordering and scope expansion, and never silently widens into an unrelated sibling. Retain HOME boundaries and existing access control.
- Scope expansion is incremental discovery, not just a one-file stat hint. Existing callers may need relinking and framework detection may need conservative follow-up; no unrelated file should be reparsed just because enrollment occurred when compatibility is proven. Use convergence with a clean index for verification.

## Current baseline

- src/workspace-config.ts already distinguishes directories: [] from missing directories and validates relative roots; no typed general workspace YAML editor yet.
- src/bin/codegraph.ts routes implicit CLI init/index upward but drops the descendant as an enrollment candidate. Ordinary index recreates the ancestor database today, with an explicit path handled differently.
- src/directory.ts:391–432 already supplies nearest-marker resolution (including config-only workspace and symlink behavior, bounded at HOME). src/mcp/proxy.ts and src/mcp/tools.ts already use it for relevant project routing; the query tool surface has no explicit project init/registration operation. Preserve ordinary reads and validate current scope before writing any mutator.

## Open decision

Should the standard MCP initialize handshake itself automatically enroll and index a descendant, or should initialize and queries only resolve the parent, with enrollment triggered by an explicit CodeGraph register/init command or tool? Recommend the latter so connecting a client does not rewrite the workspace or start indexing without intent. This is separate from the currently implemented indexing review fixes.

## Implementation contract

User authorized implementation and CLI/MCP parity. A standard MCP handshake and all read calls only resolve the nearest workspace; explicit registration behaves like implicit CLI init, calls the shared registration engine and is restricted to the selected workspace. The operator enables the write tool explicitly. Keep root full rebuilds, explicit CLI targets and resume distinct. Implement root init with repeated --scan-directory or --empty-allowed-paths, and typed config list/get/set/add/remove/unset; config edits alone do not run a sync.

Acceptance: exercise a valid empty DB, two independent nested enrollments (keep an unscanned sentinel row unchanged), repeated no-op, config validation and atomicity, mutation opt-in and workspace boundaries, direct and proxied MCP startup from descendants, and no writes at handshake. Run settled focused integration checks in scratch on supported Node 22.

## Implementation report

On my/indexing-review-improvements (HEAD c722068e plus uncommitted edits), CLI init supports repeated --scan-directory or --empty-allowed-paths. Bare init and index from a descendant enroll it under the nearest workspace and index its newly covered subtree; an explicit CLI target and root rebuild retain their distinct behavior. Config commands validate and atomically edit typed YAML under the workspace lock. Opt-in codegraph_register shares the enrollment path; connecting does not enroll. Conflicting launch/read scopes fail closed. Full rebuild acquires the shared lock before database replacement, and unverified child roots are not omitted.

Settled on Linux with /usr/bin/node v22.23.5: tsc --noEmit --pretty false and git diff --check passed; 376 tests passed and one skipped in 22 selected engine suites, plus four passed in the isolated MCP-roots suite. Producer commands are in the shell result and complete logs in .tmp/nested-workspace-final.THTpzD/{settled,mcp-roots}.log. Candidate sources and tests compare byte-for-byte with the current worktree. No full-suite or real macOS/Windows verification, no commit, no push. The repository-local config setting changed by an earlier test is separate and remains pending user authorization for restoration; no subsequent tests targeted that configuration.

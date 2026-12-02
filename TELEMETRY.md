# Telemetry

Telemetry is **off by default**, including anonymous usage statistics. Normal indexing,
queries, CLI commands, and MCP startup collect and send no telemetry, create no telemetry
identity or queue, and perform no background release checks.

If you explicitly opt in, CodeGraph collects a small set of **anonymous usage statistics** — which commands and
tools get used, which languages get indexed, which agents drive usage — so we can tell
which of the 20+ languages and 8 agent integrations deserve the most work. This page is
the complete list of what is collected. If a field isn't on this page, it isn't collected;
the ingest endpoint enforces this list as an allowlist and is itself
[public, auditable code](telemetry-worker/) in this repository.

## Choosing whether to enable telemetry

To opt in deliberately:

```bash
codegraph telemetry on         # persistent explicit choice
export CODEGRAPH_TELEMETRY=1   # opt in for processes in this environment only
```

Only `1` or `true` enables the environment override; other non-empty values disable it.
Removing an environment-only opt-in restores the stored choice, or the default of off.
An old `consent_source: default-notice` record from an earlier default-on installation
does not count as consent. A new explicit opt-in discards any old
unconsented queue before collecting new events.

To disable it, save the choice with the CLI or set an environment override:

```bash
codegraph telemetry off        # stores your choice (and deletes any unsent data)
```

```bash
export CODEGRAPH_TELEMETRY=0   # per-shell / per-CI override
export DO_NOT_TRACK=1          # the cross-tool standard — always honored
```

For one MCP server entry, add `--no-telemetry` to its arguments
(`"args": ["serve", "--mcp", "--no-telemetry"]`). That session opts out even
when it attaches to a shared daemon that is already running with telemetry enabled.
`CODEGRAPH_TELEMETRY=0` and `DO_NOT_TRACK=1` also apply to that shell's MCP sessions.
The current launcher checks consent locally when a tool call completes; the
daemon does not record calls from sessions that negotiate its telemetry veto.
Legacy clients without that veto continue under the daemon's own policy.
A shell-only opt-in stays with that launcher. If the daemon cannot confirm that it will not record the session, the
launcher serves it locally when safe. A modern writer lock permits read-only
fallback; a live legacy PID-only lock still prevents fallback.
Restart an older daemon after upgrading to restore sharing.

`--no-telemetry` may reuse a capable existing daemon, but does not start or
replace one. Environment vetoes may start a daemon after removing shell-only
telemetry overrides from its environment; an update-check veto is preserved.

`codegraph telemetry status` shows the current state, what decided it, and your machine ID.
The interactive installer (`codegraph install`) offers a default-off toggle when no choice
or override applies. Skipping the prompt, cancelling it, or using `--yes` does not opt you
in. With no stored choice, an explicit environment opt-in prints a one-line notice to
stderr before the first send; a normal default invocation remains silent.

Off means off: when disabled, CodeGraph records nothing, opens no connection to the
telemetry endpoint, and sends no "opted out" ping. Running processes recheck the stored
choice before recording, persisting, and each send. Turning it off removes the local
identity and unsent queues (including claimed queues); turning it back on creates a new
identity. An HTTP request already started cannot be recalled, but opt-out prevents later
request chunks and prevents its unsent data from being requeued.

Environment overrides still apply: `CODEGRAPH_TELEMETRY=1` explicitly forces telemetry
on for that process even when the stored choice is off; `DO_NOT_TRACK=1` takes precedence.

A saved opt-in applies to releases, not development builds. CodeGraph run from a source
checkout (a clone of this repository, or a copy of its sources) records and sends nothing
unless explicitly enabled through `CODEGRAPH_TELEMETRY=1` (or `true`). Without an environment
override, `codegraph telemetry status` reports "development build". The npm package and
the release bundles are not development builds.

Separately from telemetry, background GitHub release checks are also **off by default**.
Set `CODEGRAPH_UPDATE_CHECK=1` (or `true`) to enable background checks. Successful
checks are cached for 24 hours; failed checks wait at least an hour before retrying. The
`CODEGRAPH_NO_UPDATE_CHECK=1` and `DO_NOT_TRACK=1` overrides disable it even when enabled.
An explicit `codegraph upgrade` still contacts the release service and downloads the
requested update. The installer defaults to declining npm downloads and beta signup;
those actions require an affirmative user choice.

The npm launcher's missing-platform-bundle recovery also stays offline by default.
It uses an installed or cached bundle without network access. If neither is available,
it exits with setup guidance; `CODEGRAPH_ALLOW_DOWNLOAD=1` (or `true`) explicitly enables
the GitHub download for that invocation. `CODEGRAPH_NO_DOWNLOAD=1` takes precedence.

The MCP stdio service opens no auxiliary TCP or HTTP ports. Its shared daemon, when
used, communicates only over a local Unix-domain socket or Windows named pipe. The
loopback HTTP viewer is a separate, explicitly invoked `codegraph ui` command.

## What is collected after opting in

Every payload carries this envelope:

| field | example | notes |
|---|---|---|
| `machine_id` | `b3a8c1…` | random UUID minted only after explicit opt-in — derived from nothing |
| `codegraph_version` | `0.9.9` | |
| `os` / `arch` | `darwin` / `arm64` | platform identifiers only |
| `node_major` | `22` | major version only |
| `ci` | `false` | whether this is a CI run: the `CI` env var, or one a CI system sets (`GITHUB_ACTIONS`, `JENKINS_URL`, `TF_BUILD`, …) |
| `container` | `false` | whether CodeGraph is running inside a container or a cloud workspace (Docker, Podman, Kubernetes, Codespaces, Gitpod, a dev container). One true/false: nothing about the container is sent |
| `schema_version` | `3` | bumped when this page changes (v2 dropped the `index` event's `sqlite_backend` field; v3 added `container`) |

And one of four events:

- **`install`** — when `codegraph install` configures agents: which agents
  (`["claude","cursor",…]`), global vs project-local, and whether it was a fresh install,
  an upgrade, or a re-run.
- **`index`** — when a full index completes: the **language names** present (e.g.
  `["typescript","go"]`), the file count as a **coarse bucket** (`<100`, `100-1k`,
  `1k-10k`, `10k+`), and the duration as a bucket (`<10s`, `10-60s`, `1-5m`, `5m+`).
- **`usage_rollup`** — one line per day per tool: the tool or CLI command **name** (e.g.
  `codegraph_explore`, `init`), how many times it ran, how many errored, and — for MCP
  tools — the connecting agent's name and version from the MCP handshake (e.g.
  `Claude Code 2.1`). The Claude Code prompt hook also counts its **gate decision**
  (fired fully, fired as a hint, or did nothing — fixed counter names like
  `prompt-hook-gate-medium-segment`); the prompt itself is never read, stored, or sent.
- **`uninstall`** — when `codegraph uninstall`/`uninit` runs: which agents were removed.

Usage is **aggregated locally into daily totals** before anything is sent — there is no
per-call event stream, and nothing is sent in real time.

### The browser viewer sends nothing

`codegraph ui` (the local viewer) has no telemetry of its own. The server it starts
makes no outbound connections at all, and the page in your browser talks only to that
server on `127.0.0.1`: nothing about the symbols you open, the searches you type, or the
path you walk leaves your machine, and none of it is recorded anywhere. The only thing
telemetry ever learns about the viewer is what it learns about every command: that a
command named `ui` was run, once, on a day, in the daily `usage_rollup` above. The
command never triggers a send of its own, and `codegraph telemetry off`,
`CODEGRAPH_TELEMETRY=0`, or `DO_NOT_TRACK=1` switches off even that count, as it does
everything else on this page.

## What is never collected

- **No source code.** No file paths, file names, directory names, repository names or
  URLs, symbol names, search queries, or anything else derived from the contents of an
  indexed project.
- **No IP addresses.** The ingest endpoint never reads, logs, or stores the client IP —
  and there is no analytics vendor downstream that could. No geolocation.
- **No fingerprinting.** The machine ID is a random UUID stored in
  `~/.codegraph/telemetry.json` — delete that file (or run `codegraph telemetry off`,
  then `on`) and the old ID is gone forever, with no way to reconnect it.
- **No personal data.** No usernames, hostnames, emails, or environment variables.

## How it travels

Events POST to `telemetry.getcodegraph.com` — a first-party endpoint whose complete
source lives in [`telemetry-worker/`](telemetry-worker/) in this repository. It validates
every event and property against the allowlist above (anything else is dropped), never
reads the client IP, and rate-limits per machine ID. Sends are fire-and-forget with a
short timeout: offline or air-gapped machines buffer a bounded local file (256 KB cap)
and never retry-loop, log errors, or slow a command down. Recording refreshes the small local consent file, then increments an in-memory counter;
MCP tool calls never wait for telemetry network requests or queue writes.

## Where it is stored

Accepted events are written to **our own database on Cloudflare** (D1) and go nowhere
else. **No third-party analytics vendor receives any of this data**, because the ingest
endpoint makes no outbound requests at all — its source is the entire path your events
take, and there is nothing after it. This is a stronger guarantee than a promise not to
share: there is no second party to share with.

What is kept is checkable rather than asserted. The storage schema —
[`telemetry-worker/migrations/`](telemetry-worker/migrations/), checked in beside the
endpoint that writes it — is the complete list of what a row can hold, with a comment on
every column.

Individual events are **deleted after 90 days**. What outlives them is anonymous daily
totals: counts per day of things like operating system, version, and language, plus which
days each machine ID was active so returning-user numbers survive. No event details, and
still nothing that identifies a person or a codebase.

The engineering contract behind all of this — including the rule that schema changes must
update this page, the client, and the public endpoint in one PR — is in
[`docs/design/telemetry.md`](docs/design/telemetry.md).

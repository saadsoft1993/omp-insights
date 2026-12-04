# @oh-my-pi/omp-stats

Local observability dashboard for AI usage statistics.

## Features

- **Session log parsing**: Reads JSONL session logs from `~/.omp/agent/sessions/`
- **SQLite aggregation**: Stats storage in `bun:sqlite`, with hourly rollups so any range queries in milliseconds
- **Live web dashboard**: Opens instantly, ingests sessions in the background (newest first) and streams progress and updates to the page
- **Incremental sync**: Only processes new/modified log entries; a watcher re-syncs transcripts as they are written

## Metrics Tracked

| Metric                  | Calculation                                                                |
| ----------------------- | -------------------------------------------------------------------------- |
| Tokens/s                | `output_tokens / (duration / 1000)`                                        |
| Cache Rate              | `cache_read / (input + cache_read) * 100`                                  |
| Cache Savings           | `(uncached prompt cost - actual prompt cost) / uncached prompt cost * 100` |
| Error Rate              | `count(stopReason=error) / total_calls * 100`                              |
| API-equivalent estimate | Sum of token usage priced with the matching public API rate card           |
| Avg Latency             | Mean of `duration`                                                         |
| TTFT                    | Mean of `ttft` (time to first token)                                       |

Subscription-backed models use matching public API prices when an exact public model exists; these values estimate API-equivalent usage rather than the user's bill. Subscription-only models without a public price are reported as N/A and excluded from dollar totals.

## Accounts & quota

The Accounts page combines per-machine login state with usage and quota readings. Add or reconnect an account on the selected machines, or remove one machine's login after confirming. Plugin-managed logins must be reconnected or removed from a terminal. A grey dot means an account is not added on that machine; a dashed dot means the machine is unreachable.

When choosing a new account's priority, the hub applies the policy across the fleet. A machine that is offline receives the change when it returns. Existing `reclaimAbovePct` settings are retained; no new reclaim threshold is added automatically. Delete a priority policy on every machine if it is no longer needed.

Each login card also has a **Usage cutoff**: a percentage from 50 to 100 (empty means the default, normally 90%) and an **Enforce (hard cap)** box. The quota bars turn red from the cutoff and show a thin marker where it sits. The card says whether the cutoff "Routes traffic" or is "Alert only", and why: the provider has one account, the account has no priority yet, or there is no usage data. Saving applies it on every machine and shows each machine's result (a machine that is offline gets it when it returns, and an older hub is marked as rejected); a hub that is not part of a fleet says "This machine only". Enforce is stored but not acted on yet; it needs a patch to omp. The row appears only when the machine's hub supports it, and is off for plugin-managed logins and API keys. If the hub has account changes turned off, Save reports that and the row goes read-only.

## Usage

### Via CLI

```bash
# Start dashboard server (default: http://localhost:3847)
omp stats

# Custom port
omp stats --port 8080

# Print summary to console
omp stats --summary

# Output as JSON (for scripting)
omp stats --json
```

The dashboard answers to its `--host` name, IP addresses, `localhost`, single-label names, and `.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan`, `.home`, `.corp`, `.localdomain` and Tailscale `.ts.net` names. Any other host name (for example a reverse proxy's or tunnel's domain) is refused to block DNS rebinding unless listed in `OMP_STATS_ALLOWED_HOSTS`; a `*.` entry allows that domain's subdomains:

```bash
OMP_STATS_ALLOWED_HOSTS=stats.example.com,*.trycloudflare.com omp stats --host 0.0.0.0
```

### Programmatic

```typescript
import { getDashboardStats, syncAllSessions } from "@oh-my-pi/omp-stats";

// Sync session logs to database
const { processed, files } = await syncAllSessions();

// Get aggregated stats
const stats = await getDashboardStats();
console.log(stats.overall.totalCost);
console.log(stats.byModel[0].avgTokensPerSecond);
```

## API Endpoints

| Endpoint                       | Description                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `GET /api/stats`               | Overall stats with all breakdowns                                                  |
| `GET /api/stats/models`        | Per-model statistics                                                               |
| `GET /api/stats/folders`       | Per-folder/project statistics                                                      |
| `GET /api/stats/timeseries`    | Hourly time series data                                                            |
| `GET /api/stats/accounts`      | Per-account requests, status, quota readings and routing, plus unattributed totals |
| `GET /api/stats/accounts/flow` | Requests and tokens per account per time bucket                                    |
| `GET /api/stats/live`          | Sessions, targets, lines and latest requests of the last five minutes              |
| `GET /api/events`              | Server-sent live status: sync progress, data version, rollup backlog               |
| `GET /api/status`              | Current live status (same shape as the events)                                     |
| `POST /api/sync`               | Start a background sync; progress arrives on `/api/events`                         |

## Data Storage

- **Session logs**: `~/.omp/agent/sessions/` (JSONL files)
- **Stats database**: `~/.omp/stats.db` (SQLite)

Synchronization fetches file metadata and saved cursors in bounded batches and overlaps transcript reads, including on macOS without worker threads. Statistics and cursors commit atomically; unchanged files are skipped, and interrupted batches are retried without double-counting usage.

Full reconciliation replays scan every transcript. Unchanged transcripts retain their indexed rows while missing or stale records and unfinished links are repaired; modified transcripts are rebuilt. A temporarily unreadable transcript is retried on the next sync even if its size and modification time stay unchanged. Parsing discards message bodies after extracting statistics rather than retaining entire decoded transcripts.

Range queries read `message_rollup` / `tool_rollup` / `session_rollup`, maintained from the raw tables: triggers mark touched hours and transcripts dirty (from any omp process), and the dashboard re-rolls them newest-first in short transactions. Reads stay exact by aggregating the few dirty hours raw; during an initial build the header shows the indexing backlog.

## Dashboard

Pages: Sessions (`g n`) and Old sessions (`g h`) under Control; Relay (`g y`), Alerts (`g b`), Jobs (`g w`), Devices (`g d`), Model flow (`g q`) and Machines (`g i`, only with several machines) in the collapsible Settings group; Overview (`g o`), Models (`g m`), Accounts & quota (`g a`), Live (`g v`) and Costs (`g c`) under Usage; Requests (`g r`), Errors (`g e`) and Traces (`g t`) under Activity; Tools (`g l`), Frustration (`g f`), Projects (`g j`), Gain (`g g`) and Spotlight (`g s`) under Insights. Providers and Connections are part of Accounts & quota; old `#/providers` and `#/connections` links open it. `1`–`6` pick the time range; `g` then a letter jumps to a page. Every page revalidates when the live data version moves, so there is no refresh button.

The Accounts & quota page credits each request to the stored credential that served it (sessions record its `auth_credentials` id) and merges credentials with the same provider, email and organization into one account. A credential stored under a bare `account:<uuid>` identity is resolved to its email and organization through the usage history, and a numbered login slot of a provider (`anthropic-2`) joins the matching account of the base provider. Identity, disable state, rate-limit blocks and quota readings are read from the agent database without touching credential secrets. Each provider's request total for the range is shown as requests on accounts plus requests not tied to an account (background calls such as titles, memory and judges, environment API keys, gateways, older sessions).

omp keeps a session on one credential but can rotate it to another, and new sessions can start on a different account, so two accounts of one provider can serve traffic at the same time. The grouped provider/account table shows, per provider, the measured share of each account's requests over the last 15 minutes in its "Now" column, which is the only reliable view of current routing, and one routing line per provider shows which account served the first request of recent main sessions (subagents follow their parent) and the last observed change of that account in the selected range; these are historical observations, since a rotation can move a session afterwards. The Traffic chart stacks requests or tokens over the range, with a Provider/Account toggle. The Overview page no longer repeats any of this: it keeps the stat strips, the Activity chart and Token mix, and links to "Accounts & quota →" and "All requests →".

The Live page (`g v`) shows which sessions are sending requests to which target right now, refreshed every two seconds from the last five minutes of stored requests. Sessions are root transcripts, named by their title or project; their subagents' requests count toward the session's line. Each session card shows the last tool the session itself started (omp's intent text, never the arguments) and its subagents: running (still writing, no exit), done, waiting (ended its turn with a plain answer and can be messaged again), finished (exited) or no activity (no exit recorded and silent for 15 minutes), each with its current tool, the accounts it used and its rate. Running agents are always listed, waiting and finished ones for 10 minutes after their last entry, silent ones for 5 minutes after they went quiet. Targets are the merged accounts, the API-key gateways configured in the profile's `models.yml` (named after their models, shown even when idle) and, per provider, a "No account recorded" node for requests whose session log names no account. That node is split into housekeeping calls (journaled as `model_usage`, listed by purpose: titles, memory, judges and the like) and ordinary turns, such as turns made with an API key; which account paid for them is not recorded. Active means a completed request in the last minute; Quiet means none, though one may be in flight, since requests are logged when they complete. Rate-limited means an active block in the agent database; a quota at 95% or more is a separate warning. Lines are solid for traffic in the last minute and dashed for the last five minutes only; dots travel each line at its average rate over the last minute, so they show volume, not exact timing. While the page is open each poll also re-syncs transcripts written in the last ten minutes, so new requests appear within a couple of seconds even when the file watcher is quiet.

## License

MIT

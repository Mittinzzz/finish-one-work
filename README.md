<div align="center">

# Finish One Thing

**One task at a time. Verified done. Crash-proof.**

A local-first agent CLI for long-running coding tasks. Every task is wrapped in a
Completion Contract, executed by a least-privilege multi-agent workflow, and
checkpointed to SQLite, so "done" means proven and a killed process is just a pause.

![Node.js](https://img.shields.io/badge/node-%3E%3D20.19-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/tests-129%20passing-2EA043)
![Milestone](https://img.shields.io/badge/milestone-M4%20complete-blue)

English | [简体中文](README.zh-CN.md)

</div>

---

## Why this exists

Most agent CLIs treat "done" as a claim. Long tasks die with the terminal. Retries
re-run side effects. One all-powerful agent means one all-powerful blast radius.

Finish One Thing takes the opposite position: an agent should finish one task,
prove it finished, survive interruptions, and never repeat a confirmed action.

| Concern | Typical chat agent | Finish One Thing |
| --- | --- | --- |
| "Done" | The model says so | A verify command must exit 0 |
| Process exit | Context is lost | Checkpoints in SQLite; resume later |
| Retry after crash | Side effects re-run | Side-effect ledger skips confirmed writes |
| Cost control | Unbounded | Parent-child budget ledger, per-instance caps |
| Permissions | One agent, all tools | Role-scoped grants, one-time dispatch vouchers |
| Auditability | Chat scrollback | Queryable rows: instances, routing, budgets, effects |

## Key features

**Completion Contract.** A task is created with explicit success criteria and a
verify command. The task can only reach `COMPLETED` when every required criterion
passes. Deterministic command verification outranks model self-assessment: a Worker
claiming "tests pass" is not evidence; a zero exit code is.

**Multi-agent with separation of duties.** The Orchestrator routes. The Explorer
investigates with read-only tools. The Worker edits inside an explicit scope. The
Verifier checks the candidate artifact independently and never inherits the
Worker's conclusions. Every dispatch consumes a one-time voucher checked against
role permissions, depth limits, concurrency caps, budget, objective cycles, and
tool intersections.

**Real long-task lifecycle.** Pause, cancel, ask the user, and resume across
processes. Kill the process mid-run with `kill -9`: `task resume` detects the
orphaned run session, settles interrupted child instances, restores the budget
ledger from SQLite, and continues from the last checkpoint with the full attempt
history intact.

**Side-effect idempotency.** Every high-risk tool call (file writes, controlled
commands) is recorded under a stable idempotency key. After a resume, the same
call is recognized and skipped, so a confirmed write never executes twice.

**Budget ledger.** Turns, model calls, and wall time are reserved from parent to
child, consumed with immediate propagation up the tree, and refunded on settle.
Budget usage survives process restarts and keeps accumulating instead of
resetting.

**Provider-agnostic runtime.** One self-built ReAct runtime drives OpenAI
(Responses), Anthropic (Messages), Google Gemini, and any OpenAI-compatible
endpoint such as DeepSeek or Qwen. Vendor SDKs only carry model requests. The
loop, state machine, routing, and checkpoints are fully owned by this project,
with no vendor agent SDK in the control path.

**Auditable by construction.** Agent instances, routing decisions, budget
entries, criteria results, side effects, user requests, and checkpoints are all
persistent rows you can query with the CLI.

**Security-first defaults.** Least privilege at every hop, sandboxed shell
execution, SSRF-protected web tools, path traversal defense, and a full audit
trail. See the [security model](#security-model).

## How it works

```mermaid
flowchart TD
    T["Task + Completion Contract"] --> O["Orchestrator (root instance)"]
    O -- "one-time voucher + policy checks" --> E["Explorer (read-only)"]
    O -- "one-time voucher + policy checks" --> W["Worker (scoped writes)"]
    O -- "one-time voucher + policy checks" --> V["Verifier (independent)"]
    W -- "candidate artifact" --> V
    V --> G{"Completion gate"}
    O --> G
    G -- "all criteria PASSED" --> C["COMPLETED"]
    G -- "any criterion FAILED" --> O
```

Gate priority is deterministic: a `command` criterion is decided by the
CommandVerifier and cannot be overridden by any model. `agent_rubric` criteria
fall to the independent Verifier instance. Only when every required criterion is
`PASSED` can the task complete.

Task lifecycle is an explicit, code-enforced state machine. The model can propose
transitions; only the runtime can execute them:

```text
DRAFT → READY → RUNNING → VERIFYING → COMPLETED
                     ├── WAITING_USER  (resumable with an answer)
                     ├── PAUSED        (resumable)
                     ├── BLOCKED       (re-runnable with a fresh budget)
                     └── CANCELLED / FAILED
```

## Quick start

Requirements: Node.js >= 20.19 (Node 22 is the primary validation target), npm.
Git is optional and only needed for `git.status` / `git.diff` tools.

```bash
npm ci
npm run build
npm link
```

Put model credentials in `~/.finish/model-keys.env` (permissions must be 600):

```bash
mkdir -p ~/.finish && chmod 700 ~/.finish
cat > ~/.finish/model-keys.env <<'EOF'
DEEPSEEK_API_KEY='sk-your-key'
FINISH_OPENAI_COMPATIBLE_MODEL='deepseek-v4-flash'
EOF
chmod 600 ~/.finish/model-keys.env
```

Or export standard keys directly: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`GEMINI_API_KEY`.

Start the interactive terminal in any directory (no Git init required):

```bash
finish            # current directory
finish chat ~/projects/my-app
```

Interactive commands: `/model`, `/status`, `/history`, `/clear`, `/help`, `/exit`.

## Walkthrough: your first verified task

Create a task with a Completion Contract. The verify command defines what
"done" objectively means:

```bash
node dist/cli/index.js task create \
  --title "Create done.txt" \
  --objective "Create done.txt in the working directory containing the word finished" \
  --verify-command 'grep -q finished done.txt'
# => { "id": "9d4f2c1e-...", "status": "DRAFT", ... }
```

Run the full multi-agent workflow:

```bash
node dist/cli/index.js task agent-run 9d4f2c1e-... \
  --provider openai-compatible \
  --model deepseek-v4-flash \
  --allow-write
```

Trimmed output of a successful run:

```json
{
  "task": { "status": "COMPLETED" },
  "outcome": { "roleId": "orchestrator", "finalType": "RESULT" },
  "criteriaResults": [
    { "criterionId": "criterion-1", "status": "PASSED", "verifiedBy": "COMMAND_VERIFIER" }
  ],
  "instances": [
    { "roleId": "orchestrator", "depth": 0, "status": "SUCCEEDED" },
    { "roleId": "worker", "depth": 1, "status": "SUCCEEDED" },
    { "roleId": "verifier", "depth": 1, "status": "SUCCEEDED" }
  ]
}
```

Inspect everything that happened, as data:

```bash
node dist/cli/index.js task instances 9d4f2c1e-...
node dist/cli/index.js task requests 9d4f2c1e-...
```

## Pause, resume, crash recovery

This is the M4 milestone, built for real long tasks:

```bash
# Pause: the running loop stops safely at the next turn and saves a checkpoint
node dist/cli/index.js task pause "$TASK_ID"

# Cancel: cascades to every active agent instance; no new model or tool calls
node dist/cli/index.js task cancel "$TASK_ID"

# Answer a question the agent asked you
node dist/cli/index.js task answer "$TASK_ID" --answer "Use option A"

# Resume: from waiting-user, paused, or even a crashed process
node dist/cli/index.js task resume "$TASK_ID" \
  --provider openai-compatible --model deepseek-v4-flash --allow-write
```

The crash scenario, end to end:

```text
1. Start a run. Kill the process mid-flight (kill -9, power loss, SSH drop).
2. The run session stays OPEN in SQLite; the root instance is left mid-state.
3. Later, `task resume` from a fresh process:
   - detects the orphaned run session and marks it CRASH_RECOVERED
   - settles interrupted child instances as BLOCKED and refunds their budgets
   - rebuilds the parent-child budget ledger from persisted rows
   - restores the root instance's message history from its checkpoint
   - skips any side effect already recorded in the ledger
   - continues the task with accumulated budget and attempt history
```

`task agent-run` on a task with an unfinished root instance automatically takes
the resume path (the output reports `resumed: true`). A BLOCKED root means that
run has been settled: re-run `task agent-run` for a fresh root instance and
budget.

## CLI surface

| Command | Purpose |
| --- | --- |
| `finish` | Interactive terminal (chat plus task tools) |
| `task create` | Create a task with a Completion Contract |
| `task agent-run` | Full multi-agent run with verification gate |
| `task pause` / `task cancel` | Pause or cancel a running task |
| `task answer` / `task requests` | Answer or inspect user requests |
| `task resume` | Resume from checkpoint (waiting, paused, crashed) |
| `task instances` | Instances, criteria results, audits, budget ledger |
| `task events` / `evidence` / `iterations` | Append-only audit data |
| `react run` | Single agent instance with explicit tool grants |
| `providers` | Query provider capabilities offline, no API calls |
| `roles` / `tools` | Inspect registered roles, tools, risk levels |

## Security model

- The agent loop, state transitions, routing, budgets, and checkpoints are all
  program code. The model proposes actions; the runtime validates and executes.
- Every tool call re-intersects Role tools, Task grants, parent grants, and risk
  levels. Violations emit `TOOL_REJECTED` and are auditable.
- Dispatch requires a one-time voucher that is atomically consumed. Replays are
  rejected and recorded.
- `shell.run` accepts no shell strings. It only runs allow-listed scripts such as
  `npm test`, `test:*`, `lint`, `typecheck`, and `check:*`. Deploy, publish,
  install, arbitrary Node scripts, and network commands are refused.
- Shell execution is currently macOS-only via `sandbox-exec`: no network access,
  writes confined to the workspace and system temp dirs, credential and proxy
  environment variables filtered. Other platforms safely refuse rather than run
  unsandboxed.
- `web.fetch` blocks URL credentials, localhost, private, link-local, and
  reserved addresses, non-standard ports, and non-text responses, with time,
  redirect, and size limits.
- File tools resolve real paths and reject symlink escapes. Large outputs become
  Artifacts; only sampled head, tail, and references enter the model context.
- No vendor agent SDKs in the control loop. No automatic push, publish, or
  deploy. Secrets never enter model context, SQLite, or logs.

## Model providers

| Provider | Protocol | Status |
| --- | --- | --- |
| OpenAI | Responses API | Verified |
| Anthropic | Messages API | Verified |
| Google Gemini | Gen AI SDK | Verified |
| OpenAI-compatible | Chat Completions | DeepSeek verified, Qwen tested; other endpoints must pass the contract tests |

Configure any OpenAI-compatible service with three environment variables:

```bash
FINISH_OPENAI_COMPATIBLE_BASE_URL=https://api.deepseek.com
FINISH_OPENAI_COMPATIBLE_API_KEY_ENV=DEEPSEEK_API_KEY
FINISH_OPENAI_COMPATIBLE_MODEL=deepseek-v4-flash
```

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| M0 | Project scaffolding, full design document | Done |
| M1 | Deterministic offline loop, task and evidence persistence | Done |
| M2 | Provider-agnostic ReAct runtime, tool registry, permissions | Done |
| M3 | Recursive multi-agent dispatch, budgets, cancellation, completion gate | Done |
| M4 | Pause and resume, crash recovery, side-effect idempotency | Done |
| M5 | CLI productization: event-stream UI, reports, config, onboarding | Next |
| M6 | Web workbench: task list, details, logs, evidence, artifacts | Planned |

## Testing and evidence

- 25 test files, 129 tests, all passing. Protocol-level tests run fully offline.
- Coverage includes provider stream contract tests, tool permission enforcement,
  dispatch policy rejections (depth, concurrency, cycles, budget, tool
  intersection), voucher replay rejection, parent-child budget reservation and
  refund, cancellation propagation, the completion gate, stall fingerprinting
  and recovery routing, checkpoint restore across simulated process restarts,
  side-effect dedup after resume, and crash recovery with ledger conservation.
- Gates on every milestone: `npm run typecheck`, `npm run lint`, `npm test`,
  `npm run build`.
- Online smoke tests with real models (DeepSeek) are recorded per milestone in
  `docs/`, including a `kill -9` crash followed by a successful resume to
  `COMPLETED` with budget accumulation intact.

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

## Documentation

- `LOOP_AGENT_DESIGN.md`: the complete design document (Chinese), the single
  source of truth for requirements, interfaces, milestones, and rollback
  strategy.
- `docs/M*_ACCEPTANCE_AND_ROLLBACK.md`: per-milestone acceptance records,
  online smoke evidence, and rollback procedures.

## Project layout

```text
src/
  agent/roles/        Role definitions and registry
  core/               State machines, dispatch service, routing, budgets, verifier
  runtime/model/      Provider adapters, capability policy, model invoker
  runtime/react/      ReAct runtime, multi-agent runtime, checkpoints, ledgers
  tools/              Filesystem, shell, git, web tools
  storage/            SQLite schema, migrations, repositories
  cli/                Interactive terminal and command program
migrations/           Versioned SQL migrations with rollback scripts
```

## Limitations

- Shell execution (`shell.run`, `shell.test`) is macOS-only for now, due to the
  `sandbox-exec` isolation backend. Other platforms refuse safely.
- During a resume, newly dispatched child instances start with fresh context;
  only the root instance restores its message history.
- Resumed instances deduplicate side effects per instance. The same write
  executed by a different instance runs for real; the ledger just refuses to
  double-count it.

## License

The code is currently private and unreleased (`UNLICENSED` in `package.json`).
A license will be chosen before any public distribution.

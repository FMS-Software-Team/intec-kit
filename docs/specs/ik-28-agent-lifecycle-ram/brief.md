/ak-cook

# IK-28 — Agent lifecycle (stop after done, resume on send) + RAM estimator + capacity monitor

Jira: IK-28 (https://vtxsolution.atlassian.net/browse/IK-28). Internal working name in analysis docs: "IK-25c".

## Objective

Workers that finished and whose review has concluded keep their agent process alive for days. Measured on 2026-12-09: five idle `pi` agents in state `done` held about 1.9 GB in total, one of them alive for about 6 days. Make the queue stop those agents to release RAM, resume the exact same session when more work arrives through `intec todo send`, fall back to a fresh session when resume is impossible, and admit new agents only when the estimated RAM fits a budget. Expose live capacity data to the dashboard API.

The new behaviour is opt-in per project and ships OFF by default. It is enabled only for the `intec-kit` project during the pilot.

## Workspace

- Project alias: `intec-kit`. Base branch `dev`.
- Rename the queue branch before the first commit: `git branch -m feat/agent-lifecycle-ram`.
- Work only in this worktree.

## Read first

- `README.md`, `DESIGN.md`, and the `docs/` pages for the todo queue and the dashboard API.
- `src/todos.ts`:
  - `reconcileRunning` (~1925), `runQueue` (~2386), `dispatchItem` (~1818);
  - the admission code: `capacityContext` (~1722), the `cpu_budget` / `disk_floor_gb` checks just above it;
  - `liveTerminals` (~3166), `ownAgentTerminals` (~3182), `assertSendable` (~3310), `recordSend` (~3336), `sendTodo` (~3359–3430);
  - `reviewLockPath` (~3437), and the review conversation that types into `mainTerminal_` (~4644–4690).
- `src/pi-session.ts`: how pi stores sessions per working directory in `~/.pi/agent/sessions/--<cwd>--/`.
- `src/projects.ts`: the `runner:` block in `~/.config/intec/projects.yaml`.
- `src/dashboard/server.ts` and `src/dashboard/sse.ts`: the existing API and SSE conventions.
- `tests/todos.test.ts`, `tests/web-sse.test.ts`, `tests/web-server.test.ts`: the existing fakes for Orca, the clock and pi.

## Facts already verified (do not re-derive)

- `todo send` refuses a `running` todo. It only accepts `done`, or `failed` with a worktree.
- When the todo has no live terminal, `sendTodo` already launches a NEW session (`orca agent launch` + `buildContinuePrompt` + `clearRun`) and returns `via: 'launch'`. Stopping the agent therefore does not break `todo send`. This task upgrades that branch to "resume the same session first".
- The review loop types the findings and the ack into the worker's live terminal (`mainTerminal_`). The worker MUST stay alive until the review has concluded. Do NOT change the review mechanism.
- `orca agent launch` has no session flag. Resume must therefore use:
  - `orca terminal create --worktree path:<worktree> --command "<resume command>" --json`
  - then `orca terminal send` once the agent is ready.
- Resume commands per agent:
  - pi: `pi --session <sessionFile>` (`--session <path|id>` is supported);
  - codex: `codex resume <id>`;
  - claude: `claude --resume <id>`.
- Model/effort flags must match what `orca agent launch` would pass for that agent.
- A worktree can hold several pi sessions in the same cwd: the worker, reviewers and fixers. "Newest session file" is therefore WRONG and is forbidden.

## Approach (decided)

### A. Agent lifecycle

1. **Record the worker session.** After a worker launch, on the first pass where it can be found, record `run.session = { agent, sessionFile | sessionId, worktree, recordedAt }` once.
   - pi: the session file in the worktree's session dir whose FIRST user message contains the todo brief's unique nonce. Add a nonce line to the dispatched prompt if none exists yet.
   - codex/claude: the id reported by the agent or its session store, matched the same way.
   - If it cannot be identified, leave it unset (resume falls back later).
   - Never overwrite it with a reviewer or fixer session.
2. **When to stop.** Stop the worker agent (close its terminal with `orca terminal close`) only when ALL of these hold:
   - the project has `runner.stopAfterDone: true`;
   - `state === 'done'`;
   - the review is absent, disabled, `agreed` or `blocked` (never queued or running);
   - `needsInput` is false and there is no pending send;
   - `orca agent list` reports the agent as not working;
   - `git status --porcelain` in the worktree is clean (untracked `plans/` allowed, as elsewhere);
   - `runner.idleGraceSec` (default 120) has passed since the todo became eligible.

   If any check fails, do not stop, and write a journal line with the reason. Re-check every condition under the per-todo lock right before closing.
3. **Measure the stop.** Capture the agent's process tree (pid + children, including MCP servers) before closing. After closing, confirm the whole tree is gone. If a child survives, send SIGTERM, then SIGKILL after 10 s, and log it.
4. **Resume on send.** `todo send` on a stopped todo with a recorded session:
   - acquires the per-todo lock;
   - runs the resume command in a new terminal of the same worktree;
   - waits until the agent is ready;
   - sends the text;
   - records the send;
   - returns `via: 'resume'`. This is a new value; existing keys and values are unchanged.
5. **Fallback.** No recorded session, a missing session file, or a resume that does not become ready within 60 s:
   - use the existing `via: 'launch'` path;
   - write journal `resume-fallback` with the reason;
   - never throw to the caller because of resume alone.
6. **Grace and races.**
   - Any `todo send` cancels a pending grace for that todo. A send during the grace window types into the live terminal exactly as today.
   - Stop, resume and launch for one todo are serialized by ONE per-todo lock. Two concurrent sends must produce exactly one agent.
7. **Keep the session record.**
   - `clearRun` / `resetWorkerRun` must not erase the original worker `run.session`.
   - `run.session` survives an intec restart.
   - Reconcile at boot never closes an already-stopped agent twice.
8. **Opt-in and pilot.**
   - The `runner.stopAfterDone` default is `false`. With it off, behaviour and JSON output are byte-identical to today (snapshot test).
   - Do NOT edit the live `~/.config/intec/projects.yaml`. Document how to enable it for `intec-kit`; the PM enables it after merge.

### B. RAM estimator and admission

9. **Record each run.** Append one line per finished agent run to `~/.config/intec/capacity-stats.jsonl`, file mode 0600:
   - key: `{kind: worker|reviewer, agent, model, project}`;
   - `peakRssMb`;
   - `source: sampled|cgroup-peak`;
   - `endedAt`.

   Keep the newest 500 lines per key.
10. **Estimate.**
    - Estimate = p90 of the last 20 samples for the key, from one source only; never mix sources inside one p90.
    - Fewer than 20 samples ⇒ defaults: pi 700 MB, codex 400 MB, claude 400 MB, other 700 MB.
    - A run whose peak exceeds the estimate by more than 30% logs `estimate-miss`, and its real value is used directly for the next admission of that key.
11. **Admission.**
    - Extend the existing admission (next to `cpu_budget` / `disk_floor_gb`) with `capacity.agent_memory_budget_gb`, default 8.
    - Before spawning a worker or reviewer, the estimates of all live agents plus the new one must fit the budget. Otherwise the todo waits with a clear reason and is not spawned.
    - A resume does not use the reject path. It waits up to 60 s, re-checking, and only then returns a clear error.
    - Stopped agents count as 0.
    - Config validation rejects a budget that is not a positive number.
12. **Sample live RAM.** Every 5 s, record:
    - host `MemAvailable` / `MemTotal` from `/proc/meminfo`;
    - PSI `some avg10` from `/proc/pressure/memory`;
    - per live agent: the RSS of its process tree.

    A process that disappears between samples is skipped, not an error.

### C. API

13. **Capacity API.**
    - `GET /api/capacity` (JSON) and an SSE event `capacity` on the existing stream, at most every 5 s.
    - Payload:
      - `schemaVersion: "1"` and `generatedAt`;
      - `host {totalMb, availableMb, psiSome10}`;
      - `agents [{todoId, agent, model, rssMb, estimateMb, source, state: running|stopped}]`;
      - `budget {agentMemoryBudgetMb, reservedMb}`.
    - Additive only; `/api/state` is unchanged.
    - Behind the same auth as the other APIs. No secrets, paths outside the worktree, or command lines in the payload.
14. **Docs.** Update `README.md` and the relevant `docs/` page in the same PR:
    - the new config keys and their defaults;
    - the `via: 'resume'` value;
    - the stop conditions;
    - the pilot note;
    - `/api/capacity`.

## Done means

1. With `stopAfterDone: true`, a todo that is done with its review concluded disappears from `orca agent list` within grace + 60 s, and its whole process tree (including MCP children) is gone.
2. `todo send` afterwards returns `via: 'resume'` and is answered by the SAME session: the session file path is the recorded one, and the transcript continues in that file.
3. Session file deleted ⇒ `todo send` returns `via: 'launch'`, the journal has `resume-fallback`, and the caller sees no error.
4. Fixture with three sessions in one worktree (old worker, newest reviewer, fixer) ⇒ resume picks the worker session.
5. No stop while `needsInput`, while the review is queued or running, while the agent is working, or while the worktree is dirty. Each case is a separate test that asserts the journal reason.
6. Two concurrent sends ⇒ exactly one resume and never two agents. A send during grace ⇒ typed into the live terminal and the grace cancelled.
7. `stopAfterDone` false or absent ⇒ snapshot tests prove identical behaviour and identical JSON for `todo send/reply/show/list`. With it on, the JSON only adds keys.
8. Admission:
   - over budget ⇒ not spawned, with a clear reason;
   - right after a stop ⇒ the next spawn is not wrongly blocked;
   - fewer than 20 samples ⇒ the default is used;
   - 20 or more ⇒ p90;
   - a miss over 30% ⇒ `estimate-miss` is logged.
9. `/api/capacity` and the SSE `capacity` event match the schema, update within 5 s, need auth, and survive an agent vanishing between samples.
10. After an intec restart, `todo send` still resumes the recorded session, and nothing is closed twice.
11. `npm run build` and `npm test` pass. New and updated vitest tests cover every item above, using the existing Orca/pi/clock fakes (no real agents in tests).

## Out of scope

- Docker preview, stacks, the slice, and `qc.*` settings (IK-25a); any dashboard UI or panel (IK-25b).
- Changing the review loop mechanism; stopping master bots' own agents; CRIU or freezer.
- Auto-raising `maxParallel` from RAM data.
- Enabling the flag in the live config.
- Changing the default to `true`: that is a separate change after the pilot.

## Constraints (mandatory)

- Never touch the main checkout `/home/vif/tuan-vu/intec-kit`, its `dist/`, or `intec-web.service`.
- Never edit `~/.config/intec/todos.yaml` or `projects.yaml` by hand.
- Never run `scripts/install-*` or `intec update/install` from this worktree.
- Never bump the version, create or push tags, or `npm publish`.
- Do NOT commit anything under `plans/`. Exclude `plans/` from `git add` and check `git status` before every commit.
- Run `npm run build` and `npm test` in the FOREGROUND. pi kills background tasks after 1800 s, which would leave the worker stuck with no handoff.
- Commits use Conventional Commits in English, for example `feat(todo): stop finished workers and resume their session on send`.
- No plan IDs, phase numbers or audit labels in code, tests or commit messages.
- Commit but do not push and do not open a PR.
- No secrets or tokens in code, logs, tests or the handoff.

## Handoff

Write `plans/reports/handoff-ik-28-agent-lifecycle-ram.md` in this worktree LAST, after everything else is done. It contains:

- the commits;
- the files changed;
- each Done-means item with its evidence (test names, command output excerpts);
- the exact config snippet to enable the pilot for `intec-kit`;
- residual risks.

## Stop and ask only if

- An agent type gives no reliable way to identify its own session id at launch. Ask which fallback to use for that agent instead of guessing.
- Stopping needs a change to the review loop to work at all.
- A change would alter an existing JSON key or value of `todo send/reply/show/list`.

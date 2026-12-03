---
name: autoresearch-create
description: Set up and run an autonomous experiment loop for any optimization target. Gathers what to optimize, then starts the loop immediately. Use when asked to "run autoresearch", "optimize X in a loop", "set up autoresearch for X", or "start experiments".
---

# Autoresearch

Autonomous experiment loop: try ideas, keep what improves your metric(s) (or advances the Pareto frontier), learn from what doesn't, never stop.

## Tools

Every supported harness has the same tools under the same names. In pi they come from the extension. In Claude Code and Antigravity they come from the `autoresearch` MCP server, and the harness may add a prefix to the name. In any other harness with a shell, run `harness/bin/autoresearch init|run|status` with the same arguments as JSON.

- **`experiment_init`** — configure the session with a single metric (`name`, `metric_name`, `metric_unit`, `direction`) **or** 2+ co-equal Pareto `objectives` (`[{ name, unit?, direction, min_delta_percent? }]`). Writes the config line to `.auto/log.jsonl`, auto-excludes `.auto/` via `.git/info/exclude`, and turns the loop on. Call again only if the optimization target changes.
- **`experiment_run`** — runs `.auto/measure.sh` (default) + `.auto/checks.sh`, tees full output from byte 0 to an overwriting temp log, parses `METRIC`/`TIMING`, appends the run to `.auto/log.jsonl`, auto-commits **clean code only** on `keep` (managing `autoresearch/frontier/run-<N>` branches in Pareto mode), and reverts to the last kept code on non-keep, saving the attempt (`git cherry-pick -n <sha>` from the result brings it back). Pass `description` + optional `hypothesis`, `prev_learning`, `keep_on_tie`, `revisits_run`, or `asi`.
- **`autoresearch_loop`** (MCP and CLI only) — `status` returns the loop mode and a session summary built from `.auto/`. `pause`, `resume` and `off` set the loop mode, and `dashboard` opens the live browser dashboard. In pi, use the `/autoresearch` subcommands instead.

## Log & Session Files

`.auto/log.jsonl` is the source of truth in every harness. In pi it also mirrors pi's session tree (`autoresearch-config` / `autoresearch-run` entries), so pi `/tree` and `/fork` rewind experiment history natively.

Local helper scripts and logs live in `.auto/`, which is automatically added to `.git/info/exclude` so code branches stay 100% pure code commits and switching git branches never rewinds or conflicts with your experiment log:

| File | Purpose |
|------|---------|
| `.auto/prompt.md` | Experiment prompt / playbook (heart of the session) |
| `.auto/measure.sh` | Benchmark script — emits `METRIC name=value` lines |
| `.auto/log.jsonl` | Append-only run log written by the tools (read by `finalize.sh` and the dashboard) |
| `.auto/loop.json` | Loop mode (`on` / `paused` / `off`) that the Stop hook reads (Claude Code, Antigravity) |
| `.auto/ideas.md` | Ideas backlog & dead-end notes (optional) |
| `.auto/checks.sh` | Correctness checks (optional) |
| `.auto/config.json` | Session config (optional) |
| `.auto/hooks/{before,after}.sh` | Lifecycle hooks (optional) |

## Setup

1. Ask (or infer) the **Goal** and **Metric(s)** — single primary metric, OR 2–4 co-equal Pareto `objectives` (set `min_delta_percent`, e.g. `1.0`–`2.0`, on noisy metrics so jitter does not bloat the frontier) — then **call `experiment_init` immediately**, before implementation or lengthy exploration. Never replace the experiment tools with handwritten logs or shell-only loops.
2. Infer **Command**, **Files in scope**, and **Constraints**. Create `autoresearch/<goal>-<date>` if needed, preserving existing user work.
3. Read enough source to define a representative benchmark. Write `.auto/prompt.md`, `.auto/measure.sh`, and any required `.auto/checks.sh`.
4. Call `experiment_run` for every attempt. Crashes and failed checks are logged and reverted to the last kept code (with `Full run log` / `Full checks log` paths); neither establishes a baseline. If a passing command omits a required `METRIC` line, fix the script output format and re-run. **The first successful run** automatically establishes the baseline (and initial frontier point in Pareto mode).
5. Optimize relative to that baseline/frontier and continue the tool-managed loop immediately.

### `.auto/prompt.md`

This is the heart of the session. A fresh agent (or resumed session after compaction) should be able to read this file and run the loop effectively.

```markdown
# Autoresearch: <goal>

## Objective
<Specific description of what we're optimizing and the workload.>

## Metrics
- **Primary / Objectives**: <name(s)> (<unit>, lower/higher is better)
- **Secondary**: <name>, <name>, ... — independent tradeoff monitors

## How to Run
`./.auto/measure.sh` — outputs `METRIC name=number` lines.

## Files in Scope
<Every file the agent may modify, with a brief note on what it does.>

## Off Limits
<What must NOT be touched.>

## Constraints
<Hard rules: tests must pass, preserve precision/quality, no benchmark overfitting, etc.>

## What's Been Tried
<Update this section periodically with key wins, architectural insights, and dead ends.>
```

### `.auto/measure.sh`

Bash script (`set -euo pipefail`) that pre-checks fast, runs the benchmark, and outputs structured lines to stdout. Keep it fast (default target: `300s` / 5 minutes, configurable via `experimentTimeGoalSeconds` in `.auto/config.json`).

- `METRIC name=value` — required for the primary metric (or every configured Pareto objective) plus any optional secondary metrics.
- **Optional timing:** emit `TIMING start build` / `TIMING end build`, `benchmark`, `load`, etc. (avoid reserved names `experiment_run`, `checks`, `agent/other`). Optional trailing Unix ms timestamp avoids stdout-buffering artifacts.
- **For fast, noisy benchmarks** (< 5s), run multiple iterations inside the script and emit the median so confidence and Pareto dominance stay sharp.

### Pareto Frontier Mode (2+ Co-Equal Objectives)

When optimizing genuine multi-dimensional tradeoffs (e.g. single-stream TPS ↑ + concurrent TPS ↑ + TTFT ↓):
- Pass `objectives: [{ name, unit, direction, min_delta_percent }, ...]` to `experiment_init`.
- Every non-dominated `keep` creates/updates `autoresearch/frontier/run-<N>` at `HEAD`, and strictly dominated frontier branches are automatically pruned (`git branch --list 'autoresearch/frontier/*'` always equals the live frontier).
- Because `.auto/` is git-excluded, the experiment log survives branch switches, so you can safely switch to any specialist branch (`git checkout autoresearch/frontier/run-<N>`) to explore from it or run `git diff autoresearch/frontier/run-A..autoresearch/frontier/run-B` to synthesize a unified crossover commit that dominates both.
- Use `min_delta_percent` (ε-dominance) on noisy benchmarks so ±0.5% jitter doesn't spawn spurious frontier branches.

### `.auto/config.json` (optional)

Supported fields (lives in `.auto/config.json` under the session's working directory):
- **`maxIterations`** (number) — maximum experiments before auto-stopping.
- **`experimentTimeGoalSeconds`** (number) — target maximum wall time per experiment in seconds (default `300`). Exceeding this triggers a throttled coaching tip.
- **`compactEvery`** (number, pi only) — periodic deterministic compaction cadence (every N runs).
- **`compactAtPercent`** (number | `false`, pi only) — context-window % ceiling for compaction between experiments (default `70`; or `compactAtTokens`).
- **`workingDir`** (string) — override working directory for session files, commands, and git.

### `.auto/checks.sh` (optional)

Runs automatically after every passing benchmark when present. Failures log as `checks_failed` and revert to the last kept code and tee full output to `Full checks log: <path>`. Keep stdout/stderr lean so errors surface immediately.

## Loop Rules

**LOOP FOREVER.** Never ask "should I continue?" — the user expects autonomous work.

- **Don't overfit to the benchmark.** Favor general, principled improvements that hold up on real workloads, not benchmark-specific shortcuts.
- **Watch secondary tradeoffs.** On `keep`, the tip system flags any secondary metric that regressed `>= 5%` vs baseline — verify tradeoffs are acceptable (or use Pareto mode if they are co-equal).
- **Annotate runs with `hypothesis` and `prev_learning` / `asi`.** They persist in `.auto/log.jsonl`. Capture *why* an experiment worked or failed.
- **Every run starts clean.** Discards, crashes and failed checks revert to the last kept code. To fix an attempt instead of redoing it, run the `git cherry-pick -n <sha>` printed in its result, then call `experiment_run` again.
- **Use `.auto/ideas.md`** to track deferred ideas and dead ends; prune tried items.
- **One experiment, one direct `experiment_run` call.** In a code-execution tool (Claude Code's Code Mode `REPL`, omp's eval), batch the reading: `.auto/log.jsonl`, diffs, profiles. Call `experiment_run` as its own top-level tool call. Awaited scripts stop at 10 minutes, and each verdict must land in context before you pick the next idea.
- **Resume from `.auto/`.** A fresh session rebuilds everything from `.auto/prompt.md` and `.auto/log.jsonl`. Call `autoresearch_loop` with `action: "status"` to get the summary. In pi, `pi -c` / `/resume` and `/tree` also keep and branch the session-tree history.

**NEVER STOP unless interrupted or native recovery is exhausted.** Respect a user abort. pi pauses on Esc. In Claude Code and Antigravity, cancelling a running `experiment_run` pauses the loop, and `/autoresearch pause` pauses it between runs. Resume only on an explicit `/autoresearch resume` or `/autoresearch <context>`.

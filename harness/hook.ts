import * as fs from "node:fs";

import { autoresearchSummaryPathsFor, buildAutoresearchCompactionSummary } from "../extensions/pi-autoresearch/compaction.ts";
import { sessionFilePath } from "../extensions/pi-autoresearch/paths.ts";
import { FAILURE_STREAK_LIMIT, failureStreak, loadSession, loopPath, NO_PROGRESS_STOP_LIMIT, readLoop, writeLoop } from "./engine.ts";

type Input = Record<string, unknown>;

const AGY_STOP_PASSTHROUGH = new Set(["USER_CANCELED", "ERROR", "MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED"]);

function readInput(): Input {
  try {
    const raw = fs.readFileSync(0, "utf-8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function isAntigravity(input: Input): boolean {
  return "terminationReason" in input || "workspacePaths" in input || "conversationId" in input;
}

function cwdOf(input: Input): string {
  if (typeof input.cwd === "string" && input.cwd) return input.cwd;
  const paths = input.workspacePaths;
  if (Array.isArray(paths) && typeof paths[0] === "string") return paths[0].replace(/^file:\/\//, "");
  return process.env.CLAUDE_PROJECT_DIR || process.env.AUTORESEARCH_CWD || process.cwd();
}

function agentSessionOf(input: Input): string | undefined {
  const id = input.session_id ?? input.conversationId;
  return typeof id === "string" && id ? id : undefined;
}

function drivesLoop(input: Input, owner: string | undefined): boolean {
  if (owner === undefined) return isAntigravity(input);
  return owner === agentSessionOf(input);
}

function emit(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function continuePrompt(cwd: string): string {
  const s = loadSession(cwd);
  const last = s.results[s.results.length - 1];
  const lastLine = last ? `Last run #${last.run}: ${last.status} — ${last.description}.` : "";
  return [
    `Autoresearch loop is on (${s.results.length} runs logged). ${lastLine}`,
    "Do not stop or ask whether to continue. Pick the next idea from .auto/prompt.md and .auto/ideas.md, edit the code, and call experiment_run.",
    "If you lost context, call autoresearch_loop with action=status first.",
    "The user pauses the loop with /autoresearch pause.",
  ].join("\n");
}

function stop(input: Input): void {
  const agy = isAntigravity(input);
  const cwd = cwdOf(input);
  const loop = readLoop(cwd);
  if (loop.mode !== "on" || !drivesLoop(input, loop.owner)) return;
  if (agy && AGY_STOP_PASSTHROUGH.has(String(input.terminationReason))) {
    if (input.terminationReason === "USER_CANCELED") writeLoop(cwd, { mode: "paused", reason: "cancelled by user" });
    return;
  }
  const s = loadSession(cwd);
  if (!s.configured || s.results.length === 0) return;
  if (s.maxIterations !== null && s.results.filter((r) => r.segment === s.segment).length >= s.maxIterations) {
    writeLoop(cwd, { mode: "paused", reason: "max iterations reached" });
    return;
  }
  if (failureStreak(s) >= FAILURE_STREAK_LIMIT) {
    writeLoop(cwd, { mode: "paused", reason: `${FAILURE_STREAK_LIMIT} runs in a row without a keep` });
    return;
  }
  const progressed = loop.runsAtLastBlock !== s.results.length;
  const blocked = progressed ? 1 : (loop.blockedStops ?? 0) + 1;
  if (blocked > NO_PROGRESS_STOP_LIMIT) {
    writeLoop(cwd, { mode: "paused", reason: `agent stopped ${NO_PROGRESS_STOP_LIMIT} times without a new run`, blockedStops: 0 });
    return;
  }
  writeLoop(cwd, { blockedStops: blocked, runsAtLastBlock: s.results.length });
  const reason = continuePrompt(cwd);
  emit(agy ? { decision: "continue", reason } : { decision: "block", reason });
}

function sessionStart(input: Input): void {
  const cwd = cwdOf(input);
  const loop = readLoop(cwd);
  const workDir = loadSession(cwd).workDir;
  if (loop.mode === "off" || !fs.existsSync(sessionFilePath(workDir, "log"))) return;
  if (!drivesLoop(input, loop.owner)) return;
  const compacted = input.source === "compact";
  const context = loop.mode === "on" && compacted
    ? buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(workDir))
    : loop.mode === "on"
      ? `An autoresearch loop is on in this directory. Read .auto/prompt.md, then keep calling experiment_run. Pause with /autoresearch pause.`
      : `An autoresearch session is paused in this directory (${loop.reason ?? "paused"}). Resume with /autoresearch resume.`;
  if (isAntigravity(input)) emit({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
  else emit({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
}

const LOOP_START_ACTIONS = new Set(["on", "resume"]);

function claim(input: Input): void {
  const agentSession = agentSessionOf(input);
  if (!agentSession) return;
  const tool = String(input.tool_name ?? "");
  const action = (input.tool_input as { action?: unknown } | undefined)?.action;
  const drives = tool.endsWith("__experiment_init") || tool.endsWith("__experiment_run")
    || (tool.endsWith("__autoresearch_loop") && LOOP_START_ACTIONS.has(String(action)));
  if (!drives) return;
  const cwd = cwdOf(input);
  if (!fs.existsSync(loopPath(cwd)) || readLoop(cwd).owner === agentSession) return;
  writeLoop(cwd, { owner: agentSession });
}

const event = process.argv[2];
const input = readInput();
if (event === "stop") stop(input);
else if (event === "session-start") sessionStart(input);
else if (event === "claim") claim(input);

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("../harness/hook.ts", import.meta.url));
const RUN_TOOL = "mcp__plugin_autoresearch_autoresearch__experiment_run";
const LOOP_TOOL = "mcp__plugin_autoresearch_autoresearch__autoresearch_loop";

function project(loop) {
  const cwd = mkdtempSync(join(tmpdir(), "autoresearch-owner-"));
  mkdirSync(join(cwd, ".auto"));
  writeFileSync(
    join(cwd, ".auto", "log.jsonl"),
    [
      JSON.stringify({ type: "config", name: "owner test", metricName: "ms", metricUnit: "ms", bestDirection: "lower" }),
      JSON.stringify({ run: 1, commit: "aaa1111", metric: 10, metrics: {}, status: "keep", description: "baseline", timestamp: 1, segment: 0 }),
    ].join("\n") + "\n",
  );
  writeFileSync(join(cwd, ".auto", "loop.json"), JSON.stringify(loop) + "\n");
  return cwd;
}

function hook(event, input) {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", HOOK, event], {
    input: JSON.stringify(input),
    encoding: "utf-8",
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim() ? JSON.parse(run.stdout) : null;
}

const loopOf = (cwd) => JSON.parse(readFileSync(join(cwd, ".auto", "loop.json"), "utf-8"));

test("stop blocks the session that owns the loop", () => {
  const cwd = project({ mode: "on", owner: "driver" });
  try {
    assert.equal(hook("stop", { cwd, session_id: "driver" })?.decision, "block");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("stop lets another session in the same directory end its turn", () => {
  const cwd = project({ mode: "on", owner: "driver" });
  try {
    assert.equal(hook("stop", { cwd, session_id: "bystander" }), null);
    assert.equal(loopOf(cwd).blockedStops, undefined);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("stop lets a Claude session end its turn when no session has claimed the loop", () => {
  const cwd = project({ mode: "on" });
  try {
    assert.equal(hook("stop", { cwd, session_id: "bystander" }), null);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("stop still continues an Antigravity conversation on an unclaimed loop", () => {
  const cwd = project({ mode: "on" });
  try {
    assert.equal(hook("stop", { workspacePaths: [`file://${cwd}`], conversationId: "c1", terminationReason: "DONE" })?.decision, "continue");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("session-start stays silent in a session that does not own the loop", () => {
  const cwd = project({ mode: "on", owner: "driver" });
  try {
    assert.equal(hook("session-start", { cwd, session_id: "bystander", source: "startup" }), null);
    assert.match(hook("session-start", { cwd, session_id: "driver", source: "resume" }).hookSpecificOutput.additionalContext, /loop is on/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("claim records the session that runs an experiment or turns the loop on", () => {
  const cwd = project({ mode: "on", owner: "driver" });
  try {
    hook("claim", { cwd, session_id: "reader", tool_name: LOOP_TOOL, tool_input: { action: "status" } });
    assert.equal(loopOf(cwd).owner, "driver");
    hook("claim", { cwd, session_id: "second", tool_name: LOOP_TOOL, tool_input: { action: "resume" } });
    assert.equal(loopOf(cwd).owner, "second");
    hook("claim", { cwd, session_id: "third", tool_name: RUN_TOOL, tool_input: {} });
    assert.equal(loopOf(cwd).owner, "third");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

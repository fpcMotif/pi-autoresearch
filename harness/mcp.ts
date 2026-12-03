import { fileURLToPath } from "node:url";

import { beforeHook, Cancelled, initExperiment, openDashboard, runExperiment, statusText, writeLoop, type InitParams, type RunParams } from "./engine.ts";

type Json = Record<string, unknown>;
type RequestId = string | number;

const PROTOCOL_VERSION = "2025-06-18";
const PROGRESS_INTERVAL_MS = 15_000;

const direction = { type: "string", enum: ["lower", "higher"] };

const TOOLS = [
  {
    name: "experiment_init",
    description:
      "Initialize the autoresearch session. Call once before the first experiment_run with a single primary metric or 2+ co-equal Pareto `objectives`. Writes a config line to .auto/log.jsonl, excludes .auto/ via .git/info/exclude, and turns loop mode on. Call again only when the optimization target changes (starts a new segment).",
    inputSchema: {
      type: "object",
      required: ["name", "metric_name"],
      properties: {
        name: { type: "string", description: "Human-readable session name." },
        metric_name: { type: "string", description: "Primary metric name emitted as `METRIC <name>=<number>`." },
        metric_unit: { type: "string", description: 'Unit: "µs", "ms", "s", "kb", "mb", or "" (default).' },
        direction: { ...direction, description: 'Whether lower or higher is better (default "lower").' },
        objectives: {
          type: "array",
          description: "2+ co-equal objectives for multi-objective mode.",
          items: {
            type: "object",
            required: ["name", "direction"],
            properties: {
              name: { type: "string" },
              unit: { type: "string" },
              direction,
              weight: { type: "number", description: "Relative weight in geomean mode (default 1)." },
              min_delta_percent: { type: "number", description: "Minimum relative improvement (%) to keep (noise guard)." },
            },
          },
        },
        strategy: { type: "string", enum: ["geomean", "pareto"], description: "Selection strategy for 2+ objectives (default geomean)." },
      },
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "experiment_run",
    description:
      "Run one experiment: executes .auto/measure.sh (or `command`), then .auto/checks.sh when present, parses METRIC/TIMING lines, decides keep/discard/crash/checks_failed by a fixed rule (Pareto dominance with 2+ objectives), appends the run to .auto/log.jsonl, commits the code on keep, and on non-keep saves the attempt under refs/autoresearch/attempts/<run> and reverts to the last kept code. Use it for every attempt instead of running the benchmark yourself.",
    inputSchema: {
      type: "object",
      required: ["description"],
      properties: {
        description: { type: "string", description: "What this experiment tries (commit message on keep)." },
        hypothesis: { type: "string", description: "Why you expect it to improve the metric, written before seeing results." },
        command: { type: "string", description: "Shell command. Defaults to ./.auto/measure.sh, which is required when it exists." },
        timeout_seconds: { type: "number", description: "Benchmark timeout (default 600)." },
        checks_timeout_seconds: { type: "number", description: ".auto/checks.sh timeout (default 300)." },
        keep_on_tie: { type: "boolean", description: "Keep when the primary metric ties the best (pure simplifications)." },
        revisits_run: { type: "integer", minimum: 1, description: "Earlier discarded run retried after its assumptions changed." },
        prev_learning: { type: "string", description: "Takeaway from the previous run, attached to that run's log entry." },
        asi: { type: "object", additionalProperties: true, description: "Extra structured notes stored with the run." },
      },
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "autoresearch_loop",
    description:
      "Control and inspect the autoresearch loop. `status` returns loop mode plus a summary of the session (rules, ideas, recent runs). `on`/`resume` let the Stop hook keep the agent iterating, `pause` lets the agent stop while keeping history, `off` ends the loop, `dashboard` opens a live browser dashboard.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: { action: { type: "string", enum: ["status", "on", "resume", "pause", "off", "dashboard"] } },
    },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

let cwd = process.env.AUTORESEARCH_CWD || process.env.CLAUDE_PROJECT_DIR || process.cwd();
let clientSupportsRoots = false;
let nextOutgoingId = 1;
const pendingOutgoing = new Map<RequestId, (result: Json | undefined) => void>();
const running = new Map<RequestId, AbortController>();

function send(message: Json): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

function request(method: string, params: Json = {}): Promise<Json | undefined> {
  const id = `srv-${nextOutgoingId++}`;
  send({ id, method, params });
  return new Promise((resolve) => {
    pendingOutgoing.set(id, resolve);
    setTimeout(() => {
      if (pendingOutgoing.delete(id)) resolve(undefined);
    }, 5000).unref();
  });
}

async function refreshRoots(): Promise<void> {
  if (!clientSupportsRoots || process.env.AUTORESEARCH_CWD) return;
  const result = await request("roots/list");
  const roots = Array.isArray(result?.roots) ? (result.roots as Array<{ uri?: string }>) : [];
  const first = roots.find((r) => typeof r.uri === "string" && r.uri.startsWith("file://"));
  if (first?.uri) cwd = fileURLToPath(first.uri);
}

async function loopAction(action: string): Promise<string> {
  switch (action) {
    case "status":
      return statusText(cwd);
    case "on":
    case "resume": {
      writeLoop(cwd, { mode: "on", iterationStartedAt: Date.now(), blockedStops: 0, reason: undefined });
      const steer = await beforeHook(cwd);
      return `Loop mode: on. Continue with the next experiment.${steer ? `\n\n── before hook ──\n${steer}` : ""}`;
    }
    case "pause":
      writeLoop(cwd, { mode: "paused", reason: "paused by user" });
      return "Loop mode: paused. History is kept. Resume with autoresearch_loop action=resume.";
    case "off":
      writeLoop(cwd, { mode: "off", reason: undefined });
      return "Loop mode: off.";
    case "dashboard":
      return openDashboard(cwd);
    default:
      throw new Error(`unknown action: ${action}`);
  }
}

async function callTool(id: RequestId, name: string, args: Json, progressToken: unknown): Promise<void> {
  const controller = new AbortController();
  running.set(id, controller);
  let ticks = 0;
  const progress = progressToken === undefined
    ? undefined
    : setInterval(() => send({ method: "notifications/progress", params: { progressToken, progress: ++ticks, message: `${name} running` } }), PROGRESS_INTERVAL_MS);
  try {
    await refreshRoots();
    let text: string;
    if (name === "experiment_init") text = await initExperiment(cwd, args as unknown as InitParams);
    else if (name === "experiment_run") text = await runExperiment(cwd, args as unknown as RunParams, controller.signal);
    else if (name === "autoresearch_loop") text = await loopAction(String(args.action));
    else throw new Error(`unknown tool: ${name}`);
    send({ id, result: { content: [{ type: "text", text }], isError: text.startsWith("❌") } });
  } catch (e) {
    if (e instanceof Cancelled || controller.signal.aborted) {
      writeLoop(cwd, { mode: "paused", reason: "experiment interrupted" });
      return;
    }
    send({ id, result: { content: [{ type: "text", text: `❌ ${e instanceof Error ? e.message : String(e)}` }], isError: true } });
  } finally {
    if (progress) clearInterval(progress);
    running.delete(id);
  }
}

function handle(msg: Json): void {
  const id = msg.id as RequestId | undefined;
  const method = msg.method as string | undefined;
  if (!method) {
    if (id !== undefined && pendingOutgoing.has(id)) {
      const resolve = pendingOutgoing.get(id)!;
      pendingOutgoing.delete(id);
      resolve(msg.result as Json | undefined);
    }
    return;
  }
  const params = (msg.params ?? {}) as Json;
  switch (method) {
    case "initialize": {
      const caps = (params.capabilities ?? {}) as Json;
      clientSupportsRoots = Boolean(caps.roots);
      send({
        id,
        result: {
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "autoresearch", version: "2.2.0-harness" },
          instructions:
            "Autonomous experiment loop. Set up with experiment_init, run every attempt through experiment_run, and keep iterating while autoresearch_loop status says the loop is on.",
        },
      });
      return;
    }
    case "ping":
      send({ id, result: {} });
      return;
    case "tools/list":
      send({ id, result: { tools: TOOLS } });
      return;
    case "tools/call": {
      const meta = (params._meta ?? {}) as Json;
      void callTool(id!, String(params.name), (params.arguments ?? {}) as Json, meta.progressToken);
      return;
    }
    case "notifications/cancelled": {
      running.get(params.requestId as RequestId)?.abort();
      return;
    }
    case "notifications/roots/list_changed":
      void refreshRoots();
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));

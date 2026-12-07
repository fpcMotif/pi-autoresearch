import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { restoreLastKeptCode, SESSION_FILE_EXCLUDES, type Exec } from "../extensions/pi-autoresearch/attempts.ts";
import { autoresearchSummaryPathsFor, buildAutoresearchCompactionSummary } from "../extensions/pi-autoresearch/compaction.ts";
import { appendHookLogEntryIfConfigured, runHook, steerMessageFor, type HookPayload, type SessionSnapshot } from "../extensions/pi-autoresearch/hooks.ts";
import {
  extractAutoresearchSessionName,
  firstComparableBaseline,
  firstSuccessfulRun,
  hasAutoresearchConfigHeader,
  isAutoresearchRunEntry,
  parseJsonlEntry,
  reconstructJsonlState,
  type ReconstructedMetricDef,
  type ReconstructedRun,
} from "../extensions/pi-autoresearch/jsonl.ts";
import {
  classifyCandidate,
  classifyGeoMeanCandidate,
  computeParetoFrontier,
  findCrossoverPair,
  frontierBranchName,
  type CandidatePoint,
  type ObjectiveDef,
  type SelectionStrategy,
} from "../extensions/pi-autoresearch/pareto.ts";
import { AUTO_DIR, ensureParentDir, sessionFilePath } from "../extensions/pi-autoresearch/paths.ts";
import { resolveSecondaryDirection } from "../extensions/pi-autoresearch/projection.ts";
import { ensureAutoGitExcluded } from "../extensions/pi-autoresearch/session-log.ts";
import { DEFAULT_TIME_GOAL_SECONDS, selectExperimentTips, type SecondaryRegression } from "../extensions/pi-autoresearch/tips.ts";
import { formatDuration, summarizeTiming, TimingCollector, timingSummary, type ExperimentTiming } from "../extensions/pi-autoresearch/timing.ts";

type Direction = "lower" | "higher";
type Status = ReconstructedRun["status"];

const LLM_TAIL_LINES = 10;
const LLM_TAIL_BYTES = 4 * 1024;
const ROLLING_BUFFER_BYTES = 100 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 600;
const DEFAULT_CHECKS_TIMEOUT_SECONDS = 300;
export const NO_PROGRESS_STOP_LIMIT = 3;
export const FAILURE_STREAK_LIMIT = 20;
const DENIED_METRIC_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export interface InitParams {
  name: string;
  metric_name: string;
  metric_unit?: string;
  direction?: Direction;
  objectives?: Array<{ name: string; unit?: string; direction: Direction; weight?: number; min_delta_percent?: number }>;
  strategy?: SelectionStrategy;
}

export interface RunParams {
  description: string;
  hypothesis?: string;
  command?: string;
  timeout_seconds?: number;
  checks_timeout_seconds?: number;
  keep_on_tie?: boolean;
  revisits_run?: number;
  prev_learning?: string;
  asi?: Record<string, unknown>;
}

export type LoopMode = "on" | "paused" | "off";

export interface LoopState {
  mode: LoopMode;
  iterationStartedAt?: number;
  blockedStops?: number;
  runsAtLastBlock?: number;
  reason?: string;
  owner?: string;
}

interface AutoresearchConfig {
  maxIterations?: number;
  workingDir?: string;
  experimentTimeGoalSeconds?: number;
  selectionStrategy?: SelectionStrategy;
  objectiveWeights?: Record<string, number>;
  objectiveDirections?: Record<string, Direction>;
  maxRegressionPercent?: number | null;
}

interface Session {
  cwd: string;
  workDir: string;
  logPath: string;
  configured: boolean;
  name: string | null;
  metricName: string;
  metricUnit: string;
  direction: Direction;
  objectives: ObjectiveDef[];
  strategy: SelectionStrategy;
  maxRegressionPercent: number | null;
  secondary: ReconstructedMetricDef[];
  segment: number;
  results: ReconstructedRun[];
  maxIterations: number | null;
  timeGoalSeconds: number;
}

function readConfig(cwd: string): AutoresearchConfig {
  try {
    const configPath = sessionFilePath(cwd, "config");
    return fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf-8")) : {};
  } catch {
    return {};
  }
}

export function resolveWorkDir(cwd: string): string {
  const dir = readConfig(cwd).workingDir;
  if (!dir) return cwd;
  return path.isAbsolute(dir) ? dir : path.resolve(cwd, dir);
}

function applyConfig(s: Session, cfg: AutoresearchConfig): void {
  s.maxIterations = typeof cfg.maxIterations === "number" && cfg.maxIterations > 0 ? Math.floor(cfg.maxIterations) : null;
  s.timeGoalSeconds = typeof cfg.experimentTimeGoalSeconds === "number" && cfg.experimentTimeGoalSeconds > 0
    ? cfg.experimentTimeGoalSeconds
    : DEFAULT_TIME_GOAL_SECONDS;
  if (cfg.selectionStrategy === "geomean" || cfg.selectionStrategy === "pareto") s.strategy = cfg.selectionStrategy;
  if (typeof cfg.maxRegressionPercent === "number" && cfg.maxRegressionPercent > 0) s.maxRegressionPercent = cfg.maxRegressionPercent;

  const dirs = cfg.objectiveDirections && typeof cfg.objectiveDirections === "object" ? cfg.objectiveDirections : {};
  const dirFor = (name: string, fallback: Direction): Direction =>
    dirs[name] === "lower" || dirs[name] === "higher" ? dirs[name] : fallback;
  s.direction = dirFor(s.metricName, s.direction);
  for (const m of s.secondary) m.direction = dirFor(m.name, m.direction ?? resolveSecondaryDirection(m, s.direction));

  if (cfg.objectiveWeights && typeof cfg.objectiveWeights === "object") {
    const known = new Map<string, ObjectiveDef>();
    known.set(s.metricName, { name: s.metricName, unit: s.metricUnit, direction: s.direction, weight: 1 });
    for (const o of s.objectives) known.set(o.name, { ...o });
    for (const m of s.secondary) {
      if (!known.has(m.name)) known.set(m.name, { name: m.name, unit: m.unit, direction: resolveSecondaryDirection(m, s.direction), weight: 0 });
    }
    const active: ObjectiveDef[] = [];
    for (const [name, def] of known) {
      const w = cfg.objectiveWeights[name];
      const weight = typeof w === "number" && Number.isFinite(w)
        ? w
        : (s.objectives.find((o) => o.name === name)?.weight ?? (name === s.metricName ? 1 : 0));
      if (weight > 0) active.push({ ...def, direction: dirFor(name, def.direction), weight });
    }
    if (active.length >= 2) s.objectives = active;
    else if (active.length === 1) {
      s.objectives = [];
      s.metricName = active[0].name;
      s.metricUnit = active[0].unit ?? "";
      s.direction = active[0].direction;
    }
  } else {
    for (const o of s.objectives) o.direction = dirFor(o.name, o.direction);
  }
}

export function loadSession(cwd: string): Session {
  const workDir = resolveWorkDir(cwd);
  const logPath = sessionFilePath(workDir, "log");
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf-8") : "";
  const st = reconstructJsonlState(text);
  const s: Session = {
    cwd,
    workDir,
    logPath,
    configured: hasAutoresearchConfigHeader(text),
    name: st.name,
    metricName: st.metricName,
    metricUnit: st.metricUnit,
    direction: st.bestDirection,
    objectives: st.objectives,
    strategy: "geomean",
    maxRegressionPercent: null,
    secondary: st.secondaryMetrics,
    segment: st.currentSegment,
    results: st.results,
    maxIterations: null,
    timeGoalSeconds: DEFAULT_TIME_GOAL_SECONDS,
  };
  applyConfig(s, readConfig(cwd));
  return s;
}

const segmentRuns = (s: Session) => s.results.filter((r) => r.segment === s.segment);

function isBetter(current: number, best: number, direction: Direction): boolean {
  return direction === "lower" ? current < best : current > best;
}

function bestKept(s: Session): number | null {
  const kept = segmentRuns(s).filter((r) => r.status === "keep").map((r) => r.metric);
  if (kept.length === 0) return null;
  return s.direction === "lower" ? Math.min(...kept) : Math.max(...kept);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function confidence(s: Session): number | null {
  const cur = segmentRuns(s).filter((r) => (r.status === "keep" || r.status === "discard") && r.metric > 0);
  if (cur.length < 3) return null;
  const values = cur.map((r) => r.metric);
  const mid = median(values);
  const mad = median(values.map((v) => Math.abs(v - mid)));
  const steps: number[] = [];
  for (let i = 1; i < values.length; i++) {
    const d = Math.abs(values[i] - values[i - 1]);
    if (d > 0) steps.push(d);
  }
  const stepMedian = median(steps);
  const noise = mad > 0 && stepMedian > 0 ? Math.min(mad, stepMedian) : (mad || stepMedian);
  const baseline = firstSuccessfulRun(s.results, s.segment)?.metric ?? null;
  if (noise === 0 || baseline === null) return null;
  let best: number | null = null;
  let prev: number | null = null;
  for (const r of cur) {
    if (r.status !== "keep") continue;
    if (best === null) best = r.metric;
    else if (isBetter(r.metric, best, s.direction)) {
      prev = best;
      best = r.metric;
    }
  }
  if (best === null || best === baseline) return null;
  return Math.abs(best - (prev ?? baseline)) / noise;
}

function paretoCandidates(s: Session): CandidatePoint[] {
  const out: CandidatePoint[] = [];
  s.results.forEach((r, i) => {
    if (r.segment === s.segment && r.status === "keep") {
      out.push({ run: i + 1, commit: r.commit, description: r.description, values: { [s.metricName]: r.metric, ...r.metrics } });
    }
  });
  return out;
}

function baselineSecondary(s: Session): Record<string, number> {
  const cur = segmentRuns(s).filter((r) => r.status === "keep" || r.status === "discard");
  const base: Record<string, number> = { ...firstSuccessfulRun(cur, s.segment)?.metrics };
  for (const m of s.secondary) {
    if (base[m.name] !== undefined) continue;
    const first = cur.find((r) => r.metrics[m.name] !== undefined);
    if (first) base[m.name] = first.metrics[m.name];
  }
  return base;
}

function parseMetricLines(output: string): Map<string, number> {
  const metrics = new Map<string, number>();
  const regex = /^METRIC\s+([\w.µ]+)=(\S+)\s*$/gm;
  let match;
  while ((match = regex.exec(output)) !== null) {
    const value = Number(match[2]);
    if (!DENIED_METRIC_NAMES.has(match[1]) && Number.isFinite(value)) metrics.set(match[1], value);
  }
  return metrics;
}

function isMeasureCommand(command: string): boolean {
  const cmd = command.trim().replace(/^(?:\w+=\S*\s+)+/, "").replace(/^(?:(?:env|time|nice)\s+)+/, "");
  return /^(?:(?:bash|sh|source)\s+(?:-\w+\s+)*)?(?:\/|\.{1,2}\/|[\w.-]+\/)*(?:autoresearch\.sh|\.auto\/measure\.sh)(?:\s|$)/.test(cmd);
}

function tail(text: string, maxLines: number, maxBytes: number): { content: string; truncated: boolean } {
  let lines = text.replace(/\n$/, "").split("\n");
  const truncatedByLines = lines.length > maxLines;
  lines = lines.slice(-maxLines);
  let content = lines.join("\n");
  let truncatedByBytes = false;
  while (Buffer.byteLength(content) > maxBytes && lines.length > 1) {
    lines.shift();
    content = lines.join("\n");
    truncatedByBytes = true;
  }
  if (Buffer.byteLength(content) > maxBytes) {
    content = Buffer.from(content).subarray(-maxBytes).toString("utf-8");
    truncatedByBytes = true;
  }
  return { content, truncated: truncatedByLines || truncatedByBytes };
}

function formatNum(value: number | null, unit: string): string {
  if (value === null) return "—";
  const text = Number.isInteger(value) ? value.toLocaleString("en-US") : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return `${text}${unit}`;
}

function killTree(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
}

export class Cancelled extends Error {
  constructor() {
    super("experiment interrupted");
  }
}

interface Captured {
  code: number | null;
  timedOut: boolean;
  output: string;
}

function capture(
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; teePath?: string; onChunk?: (data: Buffer, stream: string) => void },
): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let held = 0;
    let timedOut = false;
    let tee: fs.WriteStream | undefined;
    if (opts.teePath) {
      tee = fs.createWriteStream(opts.teePath);
      tee.on("error", () => { tee = undefined; });
    }
    const onData = (stream: string) => (data: Buffer) => {
      opts.onChunk?.(data, stream);
      tee?.write(data);
      chunks.push(data);
      held += data.length;
      while (held > ROLLING_BUFFER_BYTES && chunks.length > 1) held -= chunks.shift()!.length;
    };
    child.stdout.on("data", onData("stdout"));
    child.stderr.on("data", onData("stderr"));
    const timer = opts.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; if (child.pid) killTree(child.pid); }, opts.timeoutMs)
      : undefined;
    const onAbort = () => { if (child.pid) killTree(child.pid); else child.kill(); };
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      tee?.end();
    };
    child.on("error", (err) => { done(); reject(err); });
    child.on("close", (code) => {
      done();
      if (opts.signal?.aborted) reject(new Cancelled());
      else resolve({ code, timedOut, output: Buffer.concat(chunks).toString("utf-8") });
    });
  });
}

const exec: Exec = async (cmd, args, opts) => {
  const r = await capture(cmd, args, { cwd: opts.cwd, timeoutMs: opts.timeout });
  return { code: r.code ?? 1, stdout: r.output, stderr: "" };
};

const git = (workDir: string, ...args: string[]) => exec("git", args, { cwd: workDir, timeout: 10_000 });

export function loopPath(cwd: string): string {
  return path.join(cwd, AUTO_DIR, "loop.json");
}

export function readLoop(cwd: string): LoopState {
  try {
    const parsed = JSON.parse(fs.readFileSync(loopPath(cwd), "utf-8"));
    if (parsed && (parsed.mode === "on" || parsed.mode === "paused" || parsed.mode === "off")) return parsed;
  } catch {
    return { mode: "off" };
  }
  return { mode: "off" };
}

export function writeLoop(cwd: string, patch: Partial<LoopState>): LoopState {
  const next = { ...readLoop(cwd), ...patch };
  const file = loopPath(cwd);
  ensureParentDir(file);
  fs.writeFileSync(file, JSON.stringify(next) + "\n");
  return next;
}

function snapshot(s: Session): SessionSnapshot {
  return {
    metric_name: s.metricName,
    metric_unit: s.metricUnit,
    direction: s.direction,
    baseline_metric: firstSuccessfulRun(s.results, s.segment)?.metric ?? null,
    best_metric: bestKept(s),
    run_count: s.results.length,
    goal: s.name ?? "",
  };
}

async function fireHook(payload: HookPayload, logPath: string): Promise<string | null> {
  const result = await runHook(payload);
  appendHookLogEntryIfConfigured(logPath, payload.event, result);
  return steerMessageFor(payload.event, result);
}

function lastRunEntry(logPath: string): Record<string, unknown> | null {
  if (!fs.existsSync(logPath)) return null;
  const lines = fs.readFileSync(logPath, "utf-8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parseJsonlEntry(lines[i]);
    if (isAutoresearchRunEntry(entry)) return entry;
  }
  return null;
}

export async function beforeHook(cwd: string): Promise<string | null> {
  const s = loadSession(cwd);
  if (!s.configured) return null;
  return fireHook(
    { event: "before", cwd: s.workDir, next_run: s.results.length + 1, last_run: lastRunEntry(s.logPath), session: snapshot(s) },
    s.logPath,
  );
}

function withSteer(text: string, label: string, steer: string | null): string {
  return steer ? `${text}\n\n── ${label} hook ──\n${steer}` : text;
}

export async function initExperiment(cwd: string, p: InitParams): Promise<string> {
  if (!fs.existsSync(cwd)) return `❌ Working directory does not exist: ${cwd}`;
  const before = loadSession(cwd);
  if (!fs.existsSync(before.workDir)) return `❌ workingDir from .auto/config.json does not exist: ${before.workDir}`;
  const objectives: ObjectiveDef[] = Array.isArray(p.objectives) && p.objectives.length >= 2
    ? p.objectives.map((o) => ({
        name: o.name.trim(),
        unit: o.unit ?? "",
        direction: o.direction === "higher" ? "higher" : "lower",
        ...(typeof o.weight === "number" && o.weight > 0 ? { weight: o.weight } : {}),
        ...(typeof o.min_delta_percent === "number" && o.min_delta_percent > 0 ? { minDeltaPercent: o.min_delta_percent } : {}),
      }))
    : [];
  if (p.strategy === "geomean" || p.strategy === "pareto") {
    const configPath = sessionFilePath(cwd, "config");
    ensureParentDir(configPath);
    fs.writeFileSync(configPath, JSON.stringify({ ...readConfig(cwd), selectionStrategy: p.strategy }, null, 2) + "\n");
  }
  const config: Record<string, unknown> = {
    type: "config",
    name: p.name,
    metricName: objectives[0]?.name ?? p.metric_name,
    metricUnit: objectives[0]?.unit ?? p.metric_unit ?? "",
    bestDirection: objectives[0]?.direction ?? (p.direction === "higher" ? "higher" : "lower"),
  };
  if (objectives.length >= 2) config.objectives = objectives;
  ensureAutoGitExcluded(before.workDir, AUTO_DIR);
  ensureParentDir(before.logPath);
  fs.appendFileSync(before.logPath, JSON.stringify(config) + "\n");
  writeLoop(cwd, { mode: "on", iterationStartedAt: Date.now(), blockedStops: 0, reason: undefined });

  const s = loadSession(cwd);
  const reinit = before.results.length > 0 ? " (re-initialized — new segment, new baseline needed)" : "";
  const metricLine = s.objectives.length >= 2
    ? `Multi-objective (${s.strategy === "geomean" ? "weighted geo-mean Pareto knee" : "full Pareto frontier"}): ${s.objectives.map((o) => `${o.name} (${o.unit || "unitless"}, ${o.direction})`).join(", ")}`
    : `Metric: ${s.metricName} (${s.metricUnit || "unitless"}, ${s.direction} is better)`;
  const limit = s.maxIterations !== null ? `\nMax iterations: ${s.maxIterations}` : "";
  const dir = s.workDir !== cwd ? `\nWorking directory: ${s.workDir}` : "";
  const text = `✅ Experiment initialized: "${p.name}"${reinit}\n${metricLine}${limit}${dir}\nLoop mode: on. Now run the baseline with experiment_run.`;
  return withSteer(text, "before", await beforeHook(cwd));
}

function annotatePreviousRun(logPath: string, run: number, learning: string): void {
  try {
    const lines = fs.readFileSync(logPath, "utf-8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const parsed = parseJsonlEntry(lines[i].trim());
      if (parsed && parsed.run === run) {
        const asi = parsed.asi && typeof parsed.asi === "object" && !Array.isArray(parsed.asi) ? parsed.asi : {};
        parsed.asi = { ...asi, learning };
        lines[i] = JSON.stringify(parsed);
        fs.writeFileSync(logPath, lines.join("\n"));
        return;
      }
    }
  } catch {
    return;
  }
}

function unitFromName(name: string): string {
  if (name.endsWith("µs")) return "µs";
  if (name.endsWith("_ms")) return "ms";
  if (name.endsWith("_s") || name.endsWith("_sec")) return "s";
  if (name.endsWith("_kb")) return "kb";
  if (name.endsWith("_mb")) return "mb";
  return "";
}

export async function runExperiment(cwd: string, p: RunParams, signal?: AbortSignal): Promise<string> {
  const s = loadSession(cwd);
  if (!s.configured) return "❌ No experiment session. Call experiment_init first.";
  if (!fs.existsSync(s.workDir)) return `❌ Working directory does not exist: ${s.workDir}`;
  const segCountBefore = segmentRuns(s).length;
  if (s.maxIterations !== null && segCountBefore >= s.maxIterations) {
    return `🛑 Maximum experiments reached (${s.maxIterations}). The loop is done. Call experiment_init to start a new segment.`;
  }

  const measurePath = sessionFilePath(s.workDir, "measure");
  const hasMeasure = fs.existsSync(measurePath);
  const measureRel = path.relative(s.workDir, measurePath);
  const command = p.command?.trim() || (hasMeasure ? `./${measureRel}` : "");
  if (!command) return `❌ No command provided and no ${measureRel} found. Pass command or create .auto/measure.sh.`;
  if (hasMeasure && !isMeasureCommand(command)) {
    return `❌ ${measureRel} exists — run it instead of a custom command. Omit command (defaults to ./${measureRel}).`;
  }
  const description = p.description?.trim() || command;

  const prevLearning = p.prev_learning?.trim() ?? "";
  const hadPriorRun = s.results.length > 0;
  if (prevLearning && hadPriorRun) {
    s.results[s.results.length - 1].asi = { ...s.results[s.results.length - 1].asi, learning: prevLearning };
    annotatePreviousRun(s.logPath, s.results.length, prevLearning);
  }

  const tag = createHash("sha256").update(s.workDir).digest("hex").slice(0, 8);
  const fullOutputPath = path.join(tmpdir(), `autoresearch-${tag}-last-run.log`);
  const t0 = Date.now();
  const collector = new TimingCollector(t0);
  const run = await capture("bash", ["-c", command], {
    cwd: s.workDir,
    timeoutMs: (p.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
    signal,
    teePath: fullOutputPath,
    onChunk: (data, stream) => collector.feed(data, stream),
  });
  const runEndedAt = Date.now();
  const spans = collector.finish(runEndedAt);
  spans.push({ name: "experiment_run", startedAt: t0, endedAt: runEndedAt, source: "automatic" });
  const durationSeconds = (runEndedAt - t0) / 1000;
  const benchmarkPassed = run.code === 0 && !run.timedOut;

  let checksPass: boolean | null = null;
  let checksTimedOut = false;
  let checksOutput = "";
  let checksDuration = 0;
  let checksLogPath: string | undefined;
  const checksPath = sessionFilePath(s.workDir, "checks");
  if (benchmarkPassed && fs.existsSync(checksPath)) {
    const ct0 = Date.now();
    const checks = await capture("bash", [checksPath], {
      cwd: s.workDir,
      timeoutMs: (p.checks_timeout_seconds ?? DEFAULT_CHECKS_TIMEOUT_SECONDS) * 1000,
      signal,
    });
    checksDuration = (Date.now() - ct0) / 1000;
    checksTimedOut = checks.timedOut;
    checksPass = checks.code === 0 && !checks.timedOut;
    checksOutput = checks.output.trim();
    spans.push({ name: "checks", startedAt: ct0, endedAt: Date.now(), source: "automatic" });
    checksLogPath = path.join(tmpdir(), `autoresearch-${tag}-last-checks.log`);
    try {
      fs.writeFileSync(checksLogPath, checksOutput);
    } catch {
      checksLogPath = undefined;
    }
  }
  const llmTail = tail(run.output, LLM_TAIL_LINES, LLM_TAIL_BYTES);
  const timingLines = `TIMING start experiment_run ${t0}\nTIMING end experiment_run ${runEndedAt}`;

  const parsed = parseMetricLines(run.output);
  const primary = parsed.get(s.metricName) ?? null;
  const secondaryParsed: Record<string, number> = {};
  for (const [k, v] of parsed) if (k !== s.metricName) secondaryParsed[k] = v;

  const multi = s.objectives.length >= 2;
  const paretoMode = multi && s.strategy === "pareto";
  const missing = multi ? s.objectives.filter((o) => !parsed.has(o.name)).map((o) => o.name) : (primary === null ? [s.metricName] : []);
  const invalidHigher = multi && missing.length === 0
    ? s.objectives.filter((o) => o.direction === "higher" && (parsed.get(o.name) ?? 0) <= 0).map((o) => `${o.name}=${parsed.get(o.name)}`)
    : [];
  if (benchmarkPassed && checksPass !== false && (missing.length > 0 || invalidHigher.length > 0)) {
    let err = missing.length > 0
      ? `❌ Incompatible benchmark output — exited 0 in ${formatDuration(durationSeconds)} without required METRIC line(s): ${missing.map((k) => `"METRIC ${k}=<number>"`).join(", ")}.\n`
      : `❌ Invalid benchmark output — higher-is-better objective(s) must be > 0 (got ${invalidHigher.join(", ")}).\n`;
    if (parsed.size > 0) err += `Found METRIC keys: ${[...parsed.keys()].join(", ")}.\n`;
    err += `Not logged; working tree was NOT committed or reverted. Fix the output format and re-run experiment_run.\n${timingLines}\n\n${llmTail.content}`;
    if (llmTail.truncated) err += `\n\n[Truncated. Full output: ${fullOutputPath}]`;
    return err;
  }

  const prevBest = bestKept(s);
  let status: Status;
  let metric: number;
  let dominatedRuns: number[] = [];
  let dominatedBy: number[] = [];
  let kneeNote = "";
  if (!benchmarkPassed) {
    status = "crash";
    metric = 0;
  } else if (checksPass === false) {
    status = "checks_failed";
    metric = primary ?? 0;
  } else if (multi && s.strategy === "geomean") {
    metric = primary!;
    const verdict = classifyGeoMeanCandidate({ [s.metricName]: metric, ...secondaryParsed }, paretoCandidates(s), s.objectives, s.maxRegressionPercent, p.keep_on_tie === true);
    status = verdict.status;
    if (verdict.score) {
      const perObj = s.objectives.map((o) => {
        const pct = verdict.score!.perObjectiveRawPct[o.name];
        return `${o.name} ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
      }).join(", ");
      kneeNote = `Knee (geomean): ${verdict.score.deltaPct >= 0 ? "+" : ""}${verdict.score.deltaPct.toFixed(1)}% vs baseline (${perObj})`;
    }
    if (verdict.status === "discard" && verdict.reason) kneeNote += `${kneeNote ? "\n" : ""}Discard reason: ${verdict.reason}`;
  } else if (paretoMode) {
    metric = primary!;
    const frontier = computeParetoFrontier(paretoCandidates(s), s.objectives).frontier;
    const verdict = classifyCandidate({ [s.metricName]: metric, ...secondaryParsed }, frontier, s.objectives, p.keep_on_tie === true);
    if (verdict.status === "keep") {
      status = "keep";
      dominatedRuns = verdict.dominatedRuns;
    } else {
      status = "discard";
      dominatedBy = verdict.dominatedBy;
    }
  } else {
    metric = primary!;
    const improved = prevBest === null || isBetter(metric, prevBest, s.direction);
    status = improved || (p.keep_on_tie === true && metric === prevBest) ? "keep" : "discard";
  }

  const runNumber = s.results.length + 1;
  const asi: Record<string, unknown> = p.asi && typeof p.asi === "object" && !Array.isArray(p.asi) ? { ...p.asi } : {};
  if (p.hypothesis?.trim() && !asi.hypothesis) asi.hypothesis = p.hypothesis.trim();
  if (typeof p.revisits_run === "number" && Number.isInteger(p.revisits_run) && p.revisits_run > 0) asi.revisits_run = p.revisits_run;
  if (status === "crash" && !asi.rollback_reason) {
    asi.rollback_reason = run.timedOut ? `benchmark timeout (${formatDuration(durationSeconds)})` : `benchmark failed (exit ${run.code})`;
  } else if (status === "checks_failed" && !asi.rollback_reason) {
    asi.rollback_reason = checksTimedOut ? `checks timeout (${formatDuration(checksDuration)})` : "checks.sh failed";
  }
  if (paretoMode && status === "keep") {
    asi.frontier_branch = frontierBranchName(runNumber);
    if (dominatedRuns.length > 0) asi.dominated_runs = dominatedRuns;
  } else if (paretoMode && dominatedBy.length > 0) {
    asi.dominated_by = dominatedBy;
  }

  const loopEndedAt = Date.now();
  const loop = readLoop(cwd);
  const timing: ExperimentTiming = { ...summarizeTiming(spans, loop.iterationStartedAt, loopEndedAt), warnings: [...collector.warnings] };
  const secondaryMetrics = status === "crash" ? {} : secondaryParsed;

  let commit = (await git(s.workDir, "rev-parse", "--short=7", "HEAD")).stdout.trim().slice(0, 7);
  if (!/^[0-9a-f]{7}$/.test(commit)) commit = "";
  let gitSummary = "";
  if (status === "keep") {
    const resultData = { status, [s.metricName || "metric"]: metric, ...secondaryMetrics };
    const add = await git(s.workDir, "add", "-A", "--", ".", ...SESSION_FILE_EXCLUDES);
    if (add.code !== 0) {
      gitSummary += `\n⚠️ git add failed: ${add.stdout.trim().slice(0, 200)}`;
    } else if ((await git(s.workDir, "diff", "--cached", "--quiet")).code === 0) {
      gitSummary += "\n📝 Git: nothing to commit (code tree clean)";
    } else {
      const c = await git(s.workDir, "commit", "-m", `${description}\n\nResult: ${JSON.stringify(resultData)}`);
      if (c.code === 0) {
        gitSummary += `\n📝 Git: committed — ${c.stdout.trim().split("\n")[0]}`;
        const sha = (await git(s.workDir, "rev-parse", "--short=7", "HEAD")).stdout.trim();
        if (sha.length >= 7) commit = sha.slice(0, 7);
      } else {
        gitSummary += `\n⚠️ Git commit failed: ${c.stdout.trim().slice(0, 200)}`;
      }
    }
    if (paretoMode) {
      const branch = frontierBranchName(runNumber);
      if ((await git(s.workDir, "branch", "-f", branch, "HEAD")).code === 0) gitSummary += `\n🌿 Frontier branch: ${branch}`;
      for (const d of dominatedRuns) await git(s.workDir, "branch", "-D", frontierBranchName(d));
      if (dominatedRuns.length > 0) gitSummary += ` (pruned dominated: ${dominatedRuns.map((n) => `#${n}`).join(", ")})`;
    }
  }

  const entry: ReconstructedRun = {
    run: runNumber,
    commit,
    metric,
    metrics: secondaryMetrics,
    status,
    description,
    timestamp: loopEndedAt,
    segment: s.segment,
    confidence: null,
    ...(Object.keys(asi).length > 0 ? { asi } : {}),
    timing,
    metricName: s.metricName,
    metricUnit: s.metricUnit,
    direction: s.direction,
  };
  s.results.push(entry);
  for (const name of Object.keys(secondaryMetrics)) {
    if (!s.secondary.some((m) => m.name === name)) s.secondary.push({ name, unit: unitFromName(name) });
  }
  entry.confidence = confidence(s);
  ensureAutoGitExcluded(s.workDir, AUTO_DIR);
  try {
    ensureParentDir(s.logPath);
    fs.appendFileSync(s.logPath, JSON.stringify(entry) + "\n");
  } catch (e) {
    gitSummary += `\n⚠️ Failed to write .auto/log.jsonl: ${e instanceof Error ? e.message : String(e)}`;
  }
  writeLoop(cwd, { iterationStartedAt: loopEndedAt });
  if (status !== "keep") gitSummary += await restoreLastKeptCode(exec, s.workDir, runNumber, status);

  const segRuns = segmentRuns(s);
  const baseline = firstSuccessfulRun(s.results, s.segment)?.metric ?? null;
  const badge = status === "keep" ? "✅ KEEP" : status === "discard" ? "– DISCARD" : status === "checks_failed" ? "⚠️ CHECKS FAILED" : "💥 CRASH";
  let text = `${badge} #${runNumber}: ${description}\n`;
  if (run.timedOut) text += `⏰ TIMEOUT after ${formatDuration(durationSeconds)}\n`;
  else if (!benchmarkPassed) text += `💥 Benchmark failed (exit code ${run.code}) in ${formatDuration(durationSeconds)}\n`;
  else if (checksTimedOut) text += `⏰ Checks timeout (.auto/checks.sh) after ${formatDuration(checksDuration)}\n`;
  else if (checksPass === false) text += `💥 Checks failed (.auto/checks.sh) in ${formatDuration(checksDuration)}\n`;

  if (baseline !== null) {
    text += `Baseline ${s.metricName}: ${formatNum(baseline, s.metricUnit)}`;
    if (segRuns.length > 1 && metric > 0 && (status === "keep" || status === "discard")) {
      const deltas: string[] = [];
      if (prevBest !== null && prevBest !== 0 && metric !== prevBest) {
        const pct = ((metric - prevBest) / Math.abs(prevBest)) * 100;
        deltas.push(`${pct > 0 ? "+" : ""}${pct.toFixed(1)}% vs best`);
      }
      if (baseline !== 0 && metric !== baseline) {
        const pct = ((metric - baseline) / Math.abs(baseline)) * 100;
        deltas.push(`${pct > 0 ? "+" : ""}${pct.toFixed(1)}% vs baseline`);
      }
      text += ` | this: ${formatNum(metric, s.metricUnit)}${deltas.length ? ` (${deltas.join(", ")})` : ""}`;
    } else if (status === "keep" && metric > 0) {
      text += " (new baseline)";
    }
    text += "\n";
  }
  const original = firstComparableBaseline(s.results, s.metricName, s.metricUnit, s.direction);
  if (original && original.segment !== s.segment && original.metric !== 0 && status === "keep") {
    const pct = ((metric - original.metric) / Math.abs(original.metric)) * 100;
    text += `Overall: ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline\n`;
  }
  text += `${timingLines}\n⏱ ${timingSummary(timing)}\n`;
  if (collector.warnings.length) text += `Timing notes: ${collector.warnings.join("; ")}\n`;

  const secondaryBase = baselineSecondary(s);
  if (Object.keys(secondaryMetrics).length > 0) {
    const parts = Object.entries(secondaryMetrics).map(([name, value]) => {
      const unit = s.secondary.find((m) => m.name === name)?.unit ?? "";
      const base = secondaryBase[name];
      const delta = base !== undefined && base !== 0 && segRuns.length > 1 ? ` (${value > base ? "+" : ""}${(((value - base) / base) * 100).toFixed(1)}%)` : "";
      return `${name}: ${formatNum(value, unit)}${delta}`;
    });
    text += `Secondary: ${parts.join("  ")}\n`;
  }
  if (status === "keep" && entry.confidence !== null) {
    const c = entry.confidence.toFixed(1);
    text += entry.confidence >= 2
      ? `📊 Marginal confidence: ${c}× noise floor — gain over previous best is likely real\n`
      : entry.confidence >= 1
        ? `📊 Marginal confidence: ${c}× noise floor — gain over previous best is marginal\n`
        : `⚠️ Marginal confidence: ${c}× noise floor — within noise. Consider a verification rerun.\n`;
  }
  text += `(${segRuns.length} experiments${s.maxIterations !== null ? ` / ${s.maxIterations} max` : ""})${gitSummary}`;
  text += `\n📄 Full run log: ${fullOutputPath}`;
  if (checksLogPath) text += `\n📄 Full checks log: ${checksLogPath}`;

  let consecutiveNonKeep = 0;
  for (let i = segRuns.length - 1; i >= 0 && segRuns[i].status !== "keep"; i--) consecutiveNonKeep++;
  let consecutiveCrashes = 0;
  for (let i = segRuns.length - 1; i >= 0 && (segRuns[i].status === "crash" || segRuns[i].status === "checks_failed"); i--) consecutiveCrashes++;
  const secondaryRegressions: SecondaryRegression[] = [];
  if (status === "keep" && segRuns.length > 1) {
    for (const [name, value] of Object.entries(secondaryMetrics)) {
      const base = secondaryBase[name];
      if (base === undefined || base === 0 || value === base) continue;
      const def = s.secondary.find((m) => m.name === name) ?? { name, unit: "" };
      const pct = ((value - base) / Math.abs(base)) * 100;
      if (!isBetter(value, base, resolveSecondaryDirection(def, s.direction)) && Math.abs(pct) >= 5) secondaryRegressions.push({ name, deltaPct: pct });
    }
  }
  const ideasPath = sessionFilePath(s.workDir, "ideas");
  const limitReached = s.maxIterations !== null && segRuns.length >= s.maxIterations;
  const missingParams: string[] = [];
  if (!asi.hypothesis) missingParams.push("hypothesis");
  if (hadPriorRun && !prevLearning) missingParams.push("prev_learning");
  const frontier = paretoMode ? computeParetoFrontier(paretoCandidates(s), s.objectives) : null;
  if (kneeNote) text += `\n🎯 ${kneeNote}`;
  if (frontier && frontier.frontier.length > 0) {
    text += `\n🧬 Pareto frontier (${frontier.frontier.length}): ${frontier.frontier.map((pt) => `#${pt.run} (${frontierBranchName(pt.run)})`).join(", ")}`;
  }
  const tips = selectExperimentTips({
    status,
    segmentCount: segRuns.length,
    durationSeconds,
    timeGoalSeconds: s.timeGoalSeconds,
    slowRunCount: segRuns.filter((r) => (r.timing?.runSeconds ?? 0) > s.timeGoalSeconds).length,
    consecutiveNonKeep,
    consecutiveCrashes,
    hasCustomTimingSpans: timing.spans.some((sp) => sp.source !== "automatic"),
    hasIdeas: fs.existsSync(ideasPath) && fs.readFileSync(ideasPath, "utf-8").trim().length > 0,
    hasPriorDiscards: segRuns.slice(0, -1).some((r) => r.status === "discard"),
    limitReached,
    longestPole: timing.longest ? `${timing.longest.name} (${formatDuration(timing.longest.seconds)})` : undefined,
    fullOutputPath,
    checksLogPath,
    secondaryRegressions,
    crossover: frontier ? findCrossoverPair(frontier) : null,
    missingParams,
  });
  for (const tip of tips) text += `\n${tip}`;

  text = withSteer(text, "after", await fireHook({ event: "after", cwd: s.workDir, run_entry: { ...entry }, session: snapshot(s) }, s.logPath));
  if (limitReached) {
    writeLoop(cwd, { mode: "paused", reason: "max iterations reached" });
    text += `\n\n🛑 Maximum experiments reached (${s.maxIterations}). STOP the experiment loop now.`;
  } else {
    text = withSteer(text, "before", await beforeHook(cwd));
  }
  text += `\n\n${llmTail.content}`;
  if (llmTail.truncated) text += `\n\n[Showing the tail. Full output: ${fullOutputPath}]`;
  if (checksPass === false) text += `\n\n── Checks output (last 80 lines) ──\n${checksOutput.split("\n").slice(-80).join("\n")}`;
  return text;
}

export function failureStreak(s: Session): number {
  let n = 0;
  for (let i = s.results.length - 1; i >= 0 && s.results[i].status !== "keep"; i--) n++;
  return n;
}

export function statusText(cwd: string): string {
  const loop = readLoop(cwd);
  const workDir = resolveWorkDir(cwd);
  const mode = `Loop mode: ${loop.mode}${loop.reason ? ` (${loop.reason})` : ""}`;
  if (!fs.existsSync(sessionFilePath(workDir, "log"))) return `${mode}\nNo .auto/log.jsonl yet.`;
  return `${mode}\n\n${buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(workDir))}`;
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let dashboard: { server: Server; port: number; workDir: string; html: string; clients: Set<ServerResponse>; watcher?: fs.FSWatcher } | null = null;

export async function openDashboard(cwd: string): Promise<string> {
  const workDir = resolveWorkDir(cwd);
  const logPath = sessionFilePath(workDir, "log");
  if (!fs.existsSync(logPath)) return "No .auto/log.jsonl yet — run some experiments first.";
  const name = extractAutoresearchSessionName(fs.readFileSync(logPath, "utf-8"));
  const escaped = name.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const logo = `data:image/webp;base64,${fs.readFileSync(path.join(packageRoot, "assets/logo.webp")).toString("base64")}`;
  const html = fs.readFileSync(path.join(packageRoot, "assets/template.html"), "utf-8")
    .replace("__AUTORESEARCH_TITLE__", () => escaped)
    .replace("__AUTORESEARCH_LOGO__", () => logo);

  if (dashboard && dashboard.workDir !== workDir) {
    dashboard.watcher?.close();
    dashboard.server.close();
    dashboard = null;
  }
  if (!dashboard) {
    const clients = new Set<ServerResponse>();
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        res.write("retry: 1000\n\n");
        clients.add(res);
        res.on("close", () => clients.delete(res));
        return;
      }
      if (url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(dashboard?.html ?? "");
        return;
      }
      if (url.pathname === "/autoresearch.jsonl") {
        fs.readFile(logPath, (err, data) => {
          res.writeHead(err ? 404 : 200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(err ? "" : data);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr !== "string") resolve(addr.port);
        else reject(new Error("failed to bind dashboard server"));
      });
    });
    server.unref();
    let watcher: fs.FSWatcher | undefined;
    try {
      watcher = fs.watch(logPath, () => {
        for (const c of clients) c.write(`event: jsonl-updated\ndata: ${Date.now()}\n\n`);
      });
      watcher.unref();
    } catch {
      watcher = undefined;
    }
    dashboard = { server, port, workDir, html, clients, watcher };
  }
  dashboard.html = html;
  const url = `http://127.0.0.1:${dashboard.port}`;
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
  return `Dashboard at ${url} (live updates while this MCP server runs).`;
}

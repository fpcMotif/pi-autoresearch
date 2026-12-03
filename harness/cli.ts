import * as fs from "node:fs";

import { beforeHook, initExperiment, openDashboard, runExperiment, statusText, writeLoop } from "./engine.ts";

const USAGE = `usage: autoresearch <command>
  init '<json>'     experiment_init arguments as JSON (or JSON on stdin)
  run '<json>'      experiment_run arguments as JSON (or JSON on stdin)
  run -m <text>     experiment_run with only a description
  status            loop mode and session summary
  pause | resume | off
  dashboard         open the live browser dashboard (stays up until Ctrl-C)`;

function jsonArg(args: string[]): Record<string, unknown> {
  const raw = args[0] ?? (process.stdin.isTTY ? "" : fs.readFileSync(0, "utf-8"));
  if (!raw.trim()) throw new Error("missing JSON arguments");
  return JSON.parse(raw);
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const cwd = process.env.AUTORESEARCH_CWD || process.cwd();
  let text: string;
  switch (command) {
    case "init":
      text = await initExperiment(cwd, jsonArg(rest) as never);
      break;
    case "run": {
      const params = rest[0] === "-m" ? { description: rest.slice(1).join(" ") } : jsonArg(rest);
      const controller = new AbortController();
      process.once("SIGINT", () => {
        controller.abort();
        writeLoop(cwd, { mode: "paused", reason: "experiment interrupted" });
      });
      text = await runExperiment(cwd, params as never, controller.signal);
      break;
    }
    case "status":
      text = statusText(cwd);
      break;
    case "pause":
      writeLoop(cwd, { mode: "paused", reason: "paused by user" });
      text = "Loop mode: paused.";
      break;
    case "resume": {
      writeLoop(cwd, { mode: "on", iterationStartedAt: Date.now(), blockedStops: 0, reason: undefined });
      const steer = await beforeHook(cwd);
      text = `Loop mode: on.${steer ? `\n\n── before hook ──\n${steer}` : ""}`;
      break;
    }
    case "off":
      writeLoop(cwd, { mode: "off", reason: undefined });
      text = "Loop mode: off.";
      break;
    case "dashboard":
      console.log(await openDashboard(cwd));
      setInterval(() => undefined, 1 << 30);
      await new Promise(() => undefined);
      return 0;
    default:
      console.log(USAGE);
      return command ? 2 : 0;
  }
  console.log(text);
  return text.startsWith("❌") ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`❌ ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e?.message === "experiment interrupted" ? 130 : 1);
  },
);

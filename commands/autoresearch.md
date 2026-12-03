---
description: Start, resume, pause, or inspect the autonomous experiment loop
argument-hint: "[<goal or context> | status | pause | resume | off | finalize | dashboard | help]"
---

Handle `/autoresearch $ARGUMENTS` with the `autoresearch` MCP tools. The harness may show them with a prefix, such as `mcp__plugin_autoresearch_autoresearch__experiment_run`. The skills named below come with this plugin. Claude Code lists them as `autoresearch:autoresearch-create` and `autoresearch:autoresearch-finalize`.

Take the first word of the arguments and act on the first matching row. Do nothing else.

| First word | Action |
|---|---|
| empty, `help`, `-h`, `--help` | Print the subcommands in this table and stop. Change no loop state. |
| `status` | Call `autoresearch_loop` with `action: "status"` and show the result. |
| `pause`, `off` | Call `autoresearch_loop` with `action: "pause"` (or `"off"`), report the result, and end your turn. |
| `resume` | Call `autoresearch_loop` with `action: "resume"`, read `.auto/prompt.md`, then continue the loop with `experiment_run`. |
| `dashboard`, `export` | Call `autoresearch_loop` with `action: "dashboard"` and show the URL it returns. |
| `finalize` | Call `autoresearch_loop` with `action: "off"`, then follow the `autoresearch-finalize` skill. |
| anything else | Treat all the arguments as the goal or extra context. Follow the steps below. |

For a goal or context:

1. If `.auto/prompt.md` exists, a session already exists. Call `autoresearch_loop` with `action: "resume"`, read `.auto/prompt.md` and `.auto/ideas.md`, apply the arguments as extra context, and continue with `experiment_run`.
2. Otherwise follow the `autoresearch-create` skill with the arguments as the goal. Call `experiment_init` before any long exploration.

While the loop is on, never ask whether to continue. A Stop hook brings you back after each turn until the user runs `/autoresearch pause`, the iteration cap is reached, or no new run is logged after three nudges.

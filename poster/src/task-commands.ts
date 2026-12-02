// The task workflow's commands that run in the agent job (docs/task.md): the tool guard's hook, and later the steps
// that hand the task's files on as step outputs. They read files and the environment and call the pure task-*.ts
// modules; they start no program and write nothing to GitHub.

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { parseTaskConfig } from "./task-config.ts";
import { toolRefusal } from "./task-guard.ts";

const { basename, dirname, join, resolve } = posix;

/**
 * `path` made absolute and resolved through its symbolic links, as far as it exists. A link whose target does not
 * exist yet is followed to that target, since writing it would create the target; a chain of more than 40 links
 * throws, which refuses the call.
 */
function realPath(path: string, links = 0): string {
  if (links > 40) throw new Error(`too many symbolic links at ${path}`);
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  const inParent = join(realPath(parent, links), basename(absolute));
  const link = lstatSync(inParent, { throwIfNoEntry: false });
  return link?.isSymbolicLink() ? realPath(resolve(dirname(inParent), readlinkSync(inParent)), links + 1) : inParent;
}

const root = (name: string) => (process.env[name] ? realPath(process.env[name]) : "");

/**
 * The PreToolUse hook: reads the hook's input on stdin and sets exit code 2, which blocks the call, when the guard
 * refuses it or the call cannot be checked. The workflow runs it as `... task-guard || exit 2`, so any other failure
 * blocks the call too. TASK_CONFIG names the task file the agent job read from the default branch.
 */
export function taskGuardCommand(): void {
  try {
    const config = parseTaskConfig(readFileSync(process.env.TASK_CONFIG ?? "", "utf8"));
    const { tool_name: tool, tool_input: input, agent_id: agent } = JSON.parse(readFileSync(0, "utf8")) as { tool_name: string; tool_input?: Record<string, unknown>; agent_id?: string | null };
    const roots = { work: root("TASK_WORK"), out: root("TASK_OUT"), trusted: root("TASK_TRUSTED") };
    const refusal = toolRefusal({ tool: String(tool), input: input ?? {}, roots, real: realPath, subagent: agent !== undefined && agent !== null, config });
    if (refusal === null) return;
    process.stderr.write(`task guard: ${tool} refused: ${refusal}\n`);
  } catch (error) {
    process.stderr.write(`task guard: refused, the call could not be checked: ${(error as Error).message}\n`);
  }
  process.exitCode = 2;
}

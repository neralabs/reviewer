// The task workflow's commands that run in the agent job (docs/task.md): task-start, which reads the task file, the
// pull request and the previous run; the tool guard's hook; and the steps that hand task.json and result.json on as
// step outputs. They read files, the environment and GitHub with the read-only token, and call the pure task-*.ts
// modules; they start no program and write nothing to GitHub.

import { appendFileSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { GitHub, type RepoRef } from "./github.ts";
import { requireEnv, type Settings, setOutputs } from "./settings.ts";
import { commandScript, parseTaskConfig, type TaskConfig } from "./task-config.ts";
import { allowRules, toolRefusal } from "./task-guard.ts";
import { escapes } from "./task-paths.ts";
import { mergedState, parseTaskPlan } from "./task-state.ts";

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

const RESULT_LIMIT = 60_000;
const INPUT_LIMIT = 1_000;

/** inputs_json as the task file's env pairs: each key it names set, "" when absent, every value one plain line. */
function envPairs(inputsJson: string, config: TaskConfig): Record<string, string> {
  let inputs: unknown;
  try {
    inputs = JSON.parse(inputsJson);
  } catch (error) {
    throw new Error(`inputs_json is not JSON: ${(error as Error).message}`);
  }
  if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) throw new Error("inputs_json must be an object");
  const unknown = Object.keys(inputs).find((key) => !Object.hasOwn(config.env, key));
  if (unknown !== undefined) throw new Error(`inputs_json names ${unknown}, which the task file's env does not list`);
  return Object.fromEntries(
    Object.entries(config.env).map(([key, name]) => {
      const value = (inputs as Record<string, unknown>)[key] ?? "";
      if (!["string", "number", "boolean"].includes(typeof value) || /[\r\n\0]/.test(String(value)) || String(value).length > INPUT_LIMIT) {
        throw new Error(`inputs_json: ${key} must be one line of at most ${INPUT_LIMIT} characters`);
      }
      return [name, String(value)];
    }),
  );
}

/**
 * What the agent job starts from: the task file's target pull request and its head (both "" when none is open), the
 * newest successful run of the caller workflow on the default branch that still has an unexpired task-kept (the
 * previous run, "" when none), the scripts and skill the later steps run, and the env pairs from inputs_json.
 */
export async function taskStart(args: { gh: GitHub; repo: RepoRef; markdown: string; inputsJson: string; workflowRef: string }): Promise<{ outputs: Record<string, string>; env: Record<string, string>; config: TaskConfig }> {
  const { gh, repo, markdown } = args;
  const config = parseTaskConfig(markdown);
  const env = envPairs(args.inputsJson, config);
  const prefix = `${repo.owner}/${repo.repo}/.github/workflows/`;
  const workflow = args.workflowRef.startsWith(prefix) ? args.workflowRef.slice(prefix.length).split("@")[0] ?? "" : "";
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflow)) throw new Error(`the caller workflow is not one of this repository's: ${args.workflowRef}`);
  const base = `/repos/${repo.owner}/${repo.repo}`;
  const branch = config.target.branch;
  const pulls = await gh.get<{ number: number; head: { sha: string } }[]>(`${base}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}`);
  const pull = pulls.length === 1 ? pulls[0] : undefined;
  let previous = "";
  if (pull !== undefined) {
    const { default_branch: main } = await gh.get<{ default_branch: string }>(base);
    const { workflow_runs: runs } = await gh.get<{ workflow_runs: { id: number; head_repository: { full_name: string } | null }[] }>(`${base}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(main)}&status=success&per_page=20`);
    for (const run of runs.filter((candidate) => candidate.head_repository?.full_name === `${repo.owner}/${repo.repo}`)) {
      const { artifacts } = await gh.get<{ artifacts: { expired: boolean }[] }>(`${base}/actions/runs/${run.id}/artifacts?name=task-kept`);
      if (artifacts.some((artifact) => !artifact.expired)) {
        previous = String(run.id);
        break;
      }
    }
  }
  const outputs = {
    pull: pull === undefined ? "" : String(pull.number),
    head: pull?.head.sha ?? "",
    previous_run: previous,
    branch,
    plan_script: commandScript(config.commands.plan),
    export_script: commandScript(config.commands.export),
    skill: config.skill,
  };
  return { outputs, env, config };
}

/**
 * `task-start`: reads TASK_FILE from the caller's checkout at the run commit (TASK_WORK), writes it to TASK_CONFIG for the later
 * steps and the guard, sets taskStart's outputs, and adds the env pairs to GITHUB_ENV, so the plan, model and export
 * steps get them without a value ever written into a `run:` line.
 */
export async function taskStartCommand(s: Settings): Promise<void> {
  const taskFile = requireEnv("TASK_FILE");
  if (escapes(taskFile)) throw new Error(`task_file must be a relative path inside the repository: ${taskFile}`);
  const markdown = readFileSync(posix.join(requireEnv("TASK_WORK"), taskFile), "utf8");
  const { outputs, env } = await taskStart({ gh: new GitHub(requireEnv("GITHUB_TOKEN")), repo: s.repo, markdown, inputsJson: process.env.INPUTS_JSON || "{}", workflowRef: requireEnv("GITHUB_WORKFLOW_REF") });
  writeFileSync(requireEnv("TASK_CONFIG"), markdown);
  setOutputs(outputs);
  const lines = Object.entries(env).map(([name, value]) => `${name}=${value}\n`).join("");
  if (lines !== "") appendFileSync(requireEnv("GITHUB_ENV"), lines);
}

/** task.json as step outputs, checked against the task file and the max_turns input. */
export function planOutputs(json: string, config: TaskConfig, maxTurns: number): Record<string, string> {
  const plan = parseTaskPlan(json, config, maxTurns);
  return { run: plan.run, note: plan.note, state: JSON.stringify(plan.state), max_turns: String(plan.maxTurns ?? maxTurns) };
}

/** result.json as one step output, its state checked over the plan's `planState` and its notes a list of strings. */
export function resultOutputs(json: string, config: TaskConfig, planState: Record<string, string>): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new Error(`result.json is not JSON: ${(error as Error).message}`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("result.json must be an object");
  const { state = {}, notes = [], ...extra } = value as Record<string, unknown>;
  const unknown = Object.keys(extra)[0];
  if (unknown !== undefined) throw new Error(`result.json has an unknown key: ${unknown}`);
  if (!Array.isArray(notes) || !notes.every((note) => typeof note === "string")) throw new Error("result.json: notes must be a list of strings");
  mergedState(planState, state as Record<string, string>, config);
  const result = JSON.stringify({ state, notes });
  if (result.length > RESULT_LIMIT) throw new Error(`result.json is too long for a step output: ${result.length} characters`);
  return { result };
}

const taskConfig = () => parseTaskConfig(readFileSync(requireEnv("TASK_CONFIG"), "utf8"));

/** `task-plan-outputs <task.json>`. */
export function taskPlanOutputsCommand(path: string): void {
  const maxTurns = Number(requireEnv("MAX_TURNS"));
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error("the max_turns input must be a positive integer");
  setOutputs(planOutputs(readFileSync(path, "utf8"), taskConfig(), maxTurns));
}

/** `task-result-outputs <result.json>`: TASK_STATE is the plan step's state output. */
export function taskResultOutputsCommand(path: string): void {
  setOutputs(resultOutputs(readFileSync(path, "utf8"), taskConfig(), JSON.parse(process.env.TASK_STATE || "{}") as Record<string, string>));
}

/** `task-allowed`: the --allowedTools list for the run, from TASK_CONFIG and the TASK_WORK, TASK_OUT and TASK_TRUSTED roots. */
export function taskAllowedCommand(): void {
  const roots = { work: root("TASK_WORK"), out: root("TASK_OUT"), trusted: root("TASK_TRUSTED") };
  process.stdout.write(`${allowRules(taskConfig(), roots).join(",")}\n`);
}

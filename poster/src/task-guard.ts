// The task workflow's tool guard: the rules its PreToolUse hook (`cli.ts task-guard`) applies to every tool call of
// the task's model and its subagents. Bash runs only the task file's model commands, from the trusted copy, each
// argument of its declared kind; the file tools read only the work tree and the run folder (the stable tree is inside
// it), and write only the model's own files there (the task file's `writable`); tools that run nothing pass; every
// other tool is refused. The guard judges the POSIX paths Claude Code gives it on the Linux runner. Ported from
// rerail's release-prep tool guard (docs/task.md).

import { posix } from "node:path";
import type { ArgKind, ModelCommand, TaskConfig } from "./task-config.ts";

const { basename, isAbsolute, normalize, resolve } = posix;

/** The work tree, the run folder and the trusted copy, absolute and resolved through their links. */
export interface GuardRoots {
  work: string;
  out: string;
  trusted: string;
}

type Real = (path: string) => string;
type Input = Record<string, unknown>;

/** Whether `path` is `root` or under it. An empty root holds nothing. */
export const within = (path: string, root: string): boolean => root !== "" && (path === root || path.startsWith(`${root}/`));

/** Whether `path` is a file in the run folder `out`: one of `files`, or one under one of `folders`. */
function ownFile(path: string, out: string, folders: string[], files: string[]): boolean {
  if (!within(path, out) || path === out) return false;
  const rest = path.slice(out.length + 1);
  return files.includes(rest) || folders.some((folder) => rest.startsWith(`${folder}/`) && rest.length > folder.length + 1);
}

const SHA = /^[0-9a-f]{40}$/;
/** An argument the guard lets a command take: path characters only, so nothing in it is shell syntax. */
const PLAIN = /^[A-Za-z0-9._/-]+$/;

/**
 * Whether `path` is written as the one path it names: no `.` or `..` segment and no doubled slash. A `..` after a
 * link leads where the link's target says, not where the text does, so such a path is refused rather than resolved.
 */
const normalPath = (path: string) => normalize(path) === path;

/** Whether `arg` is of `kind`, read through `real`. */
function argFits(arg: string, kind: ArgKind, roots: GuardRoots, real: Real): boolean {
  if (kind === "sha") return SHA.test(arg);
  if (!normalPath(arg)) return false;
  if (kind === "out") return real(arg) === roots.out;
  if (kind === "work") return real(arg) === roots.work;
  return arg.endsWith(".json") && ownFile(real(arg), roots.out, kind.fileIn, []);
}

/** Whether `args` fit `command`'s declared arguments: every required one, the optional ones in order, no more. */
function argsFit(args: string[], command: ModelCommand, roots: GuardRoots, real: Real): boolean {
  const required = command.args.filter((arg) => !arg.optional).length;
  if (args.length < required || args.length > command.args.length) return false;
  return args.every((arg, index) => {
    const declared = command.args[index];
    return declared !== undefined && argFits(arg, declared.kind, roots, real);
  });
}

/** Why the Bash `command` may not run, or null. */
function bashRefusal(command: unknown, roots: GuardRoots, real: Real, config: TaskConfig): string | null {
  const words = String(command ?? "").split(" ");
  if (words.some((word) => !PLAIN.test(word))) return "the command holds something other than a script and plain arguments";
  const [node, script, ...args] = words;
  const forms = new Map(config.commands.model.map((form) => [`${roots.trusted}/${form.run}`, form]));
  const form = script === undefined ? undefined : forms.get(script);
  if (node !== "node" || form === undefined) return `only these run: node ${[...forms.keys()].join(", node ")}`;
  return argsFit(args, form, roots, real) ? null : `${basename(form.run)} takes other arguments here; see the ${config.skill} skill`;
}

/** Why a path a file tool names is refused before it is resolved: the tools expand `~` and may expand a variable, so only a plain absolute path is checked. */
function unplainPath(path: unknown): string | null {
  const text = String(path);
  if (text.startsWith("~") || text.includes("$")) return "a path may not start with `~` or hold `$`";
  if (!isAbsolute(text)) return "a path must be absolute";
  return normalPath(text) ? null : "a path may not hold a `.` or `..` segment or a doubled slash";
}

/** Whether a Glob or Grep pattern stays under the folder it searches: not absolute, no `~`, `$` or `..`. */
function relativePattern(pattern: unknown): boolean {
  if (pattern === undefined) return true;
  const text = String(pattern);
  return !isAbsolute(text) && !text.startsWith("~") && !text.includes("$") && !text.split("/").includes("..");
}

/** Why reading `path` (default: the work tree) is refused, or null. */
function readRefusal(path: unknown, roots: GuardRoots, real: Real): string | null {
  const unplain = path === undefined ? null : unplainPath(path);
  if (unplain !== null) return unplain;
  const target = real(path === undefined ? roots.work : String(path));
  return within(target, roots.work) || within(target, roots.out) ? null : "reads only the work tree and the run folder";
}

/** The fields a file tool takes a path in. Every one a call carries is checked, whichever its tool reads. */
const PATH_KEYS = ["file_path", "path", "notebook_path"];
const paths = (input: Input) => PATH_KEYS.filter((key) => input[key] !== undefined).map((key) => input[key]);

function searchRefusal(tool: string, input: Input, roots: GuardRoots, real: Real): string | null {
  if (!relativePattern(input.glob) || (tool === "Glob" && !relativePattern(input.pattern))) return "a search pattern may not be absolute or hold `..`";
  const named = paths(input);
  for (const path of named.length === 0 ? [undefined] : named) {
    const refused = readRefusal(path, roots, real);
    if (refused !== null) return refused;
  }
  return null;
}

/** Why a file-writing call is refused, or null; a subagent writes only the task file's `writable.subagentFolders`. */
function writeRefusal(input: Input, roots: GuardRoots, real: Real, subagent: boolean, config: TaskConfig): string | null {
  const named = paths(input);
  for (const path of named.length === 0 ? [""] : named) {
    const refused = writeRefusalOf(path, roots, real, subagent, config);
    if (refused !== null) return refused;
  }
  return null;
}

function writeRefusalOf(path: unknown, roots: GuardRoots, real: Real, subagent: boolean, config: TaskConfig): string | null {
  const unplain = unplainPath(path);
  if (unplain !== null) return unplain;
  const { files, folders, subagentFolders } = config.writable;
  if (subagent) return ownFile(real(String(path)), roots.out, subagentFolders, []) ? null : `a subagent writes only in ${subagentFolders.join("/, ")}/ in the run folder`;
  return ownFile(real(String(path)), roots.out, folders, files) ? null : `writes only ${[...files, ...folders.map((folder) => `${folder}/`)].join(", ")} in the run folder; the work tree changes only through the task's commands`;
}

/** Tools that run nothing and read nothing outside the session: left to the permission rules. */
const INERT = new Set(["Agent", "Task", "SendMessage", "ToolSearch", "TodoWrite", "Skill"]);
const SEARCH = new Set(["Read", "Grep", "Glob"]);
const WRITE = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * Why the tool call `tool` with `input` may not run, or null. `roots` are absolute and resolved; `real(path)` resolves
 * a path through its links; `subagent` is true for a subagent's call. An empty root refuses everything.
 */
export function toolRefusal(args: { tool: string; input: Input; roots: GuardRoots; real: Real; subagent: boolean; config: TaskConfig }): string | null {
  const { tool, input, roots, subagent, config } = args;
  if (roots.work === "" || roots.out === "" || roots.trusted === "") return "the guard has no roots: TASK_WORK, TASK_OUT and TASK_TRUSTED must be set";
  // Resolved here, whatever `real` does, so a `..` never walks out of a root.
  const real = (path: string) => args.real(resolve(path));
  if (INERT.has(tool)) return null;
  if (tool === "Bash") return bashRefusal(input.command, roots, real, config);
  if (SEARCH.has(tool)) return searchRefusal(tool, input, roots, real);
  if (WRITE.has(tool)) return writeRefusal(input, roots, real, subagent, config);
  return `${tool} is not a tool the task runs`;
}

/** An absolute root the permission rules may name: no comma, space or parenthesis that could end a rule. */
const RULE_ROOT = /^\/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$/;

/**
 * The permission rules `--allowedTools` gives a task run, which dontAsk needs before it lets a call reach the guard:
 * reads in the work tree and the run folder, edits to the task file's writable files and folders in the run folder,
 * the model commands from the trusted copy, Agent and SendMessage. The guard still checks every call.
 */
export function allowRules(config: TaskConfig, roots: GuardRoots): string[] {
  for (const root of [roots.work, roots.out, roots.trusted]) if (!RULE_ROOT.test(root)) throw new Error(`a root the rules name must be a plain absolute path: ${root}`);
  return [
    `Read(/${roots.work}/**)`,
    `Read(/${roots.out}/**)`,
    ...config.writable.files.map((file) => `Edit(/${roots.out}/${file})`),
    ...config.writable.folders.map((folder) => `Edit(/${roots.out}/${folder}/**)`),
    ...config.commands.model.map((command) => `Bash(node ${roots.trusted}/${command.run}:*)`),
    "Agent",
    "SendMessage",
  ];
}

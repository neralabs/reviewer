// A repository's task file: Markdown with one fenced block opened with ```json reviewer-task, read from the default
// branch only (as REVIEW.md is), so a pull request can never change what a task run may do. It names the skill the
// model runs, the one branch the push job writes, the paths and package.json keys a run may change, the folders the
// model may write, the commands the plan, model and export steps run, and the comment and commit the push job writes.
// Unknown keys are an error, and so is anything the tool guard or the push job could not check (docs/task.md).

const BLOCK = /^```json reviewer-task[ \t]*\n([\s\S]*?)^```/gm;

/** What one argument of a model command must be: a 40-hex sha, the run folder, the work tree, or a JSON file directly in one of the named run-folder folders. */
export type ArgKind = "sha" | "out" | "work" | { fileIn: string[] };

export interface ModelCommand {
  /** The script, relative to the trusted copy; it runs as `node <trusted>/<run> <args>`. */
  run: string;
  args: { kind: ArgKind; optional: boolean }[];
}

export type PackageJsonKeyRule = { type: "string-list"; maxItems: number; itemLength: [number, number] } | { type: "repository"; repo: string };

export interface TaskConfig {
  skill: string;
  target: { branch: string; baseAuthor: string };
  editablePaths: string[];
  packageJsonKeys: Record<string, PackageJsonKeyRule>;
  writable: { files: string[]; folders: string[]; subagentFolders: string[] };
  commands: { plan: string; export: string; model: ModelCommand[] };
  /** inputs_json key -> the environment variable the plan and export commands get it in. */
  env: Record<string, string>;
  comment: { marker: string; state: string[] };
  commit: { subject: string };
}

type Json = Record<string, unknown>;

const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const SEGMENT = /^[A-Za-z0-9._@-]+$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Variables a task file may not set: the runner's, the workflow's own and those that change how node or git run. */
const RESERVED_ENV = /^(?:TASK_|GITHUB_|RUNNER_|ACTIONS_|AWS_|GIT_|NODE_|NPM_|CLAUDE_|ANTHROPIC_|LD_|DYLD_|PYTHON|PERL|RUBY)|^(?:PATH|HOME|GH_TOKEN|GH_REPO|CI|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|IFS|CDPATH|JAVA_TOOL_OPTIONS|TMPDIR|SHELL)$/;
const SUBJECT_FIELD = /\{([^}:]*)(?::(\d+))?\}/g;

function fail(message: string): never {
  throw new Error(`task file: ${message}`);
}

function object(value: unknown, where: string, keys: string[]): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object`);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) fail(`${where} has an unknown key: ${unknown}`);
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  if (missing !== undefined) fail(`${where} needs ${missing}`);
  return value as Json;
}

function text(value: unknown, where: string, pattern = /^[^\n]+$/): string {
  if (typeof value !== "string" || !pattern.test(value)) fail(`${where} must be ${pattern === NAME ? "a lowercase name" : "a non-empty line of text"}`);
  return value;
}

function list(value: unknown, where: string, check: (item: unknown) => boolean): string[] {
  if (!Array.isArray(value) || !value.every(check)) fail(`${where} must be a list of ${where === "writable" ? "plain names" : "valid entries"}`);
  return value as string[];
}

/** Whether `path` is a plain relative path: segments of letters, digits, `.`, `_`, `@` and `-`, none `.` or `..`. */
const plainPath = (path: unknown) => typeof path === "string" && path.split("/").every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..");

/** Whether `pattern` is an editable-path glob: optionally negated, relative, no backslash and no `..` segment. */
const plainGlob = (pattern: unknown) => {
  if (typeof pattern !== "string") return false;
  const body = pattern.startsWith("!") ? pattern.slice(1) : pattern;
  return body !== "" && !body.startsWith("/") && !body.includes("\\") && !body.split("/").some((segment) => segment === ".." || segment === "");
};

const plainSegment = (name: unknown) => typeof name === "string" && SEGMENT.test(name) && name !== "." && name !== "..";

function argKind(spelled: unknown): { kind: ArgKind; optional: boolean } {
  if (typeof spelled !== "string") fail("a model command argument must be a string");
  const optional = spelled.endsWith("?");
  const name = optional ? spelled.slice(0, -1) : spelled;
  if (name === "sha" || name === "out" || name === "work") return { kind: name, optional };
  const folders = name.startsWith("file-in:") ? name.slice("file-in:".length).split(",") : [];
  if (folders.length === 0 || !folders.every(plainSegment)) fail(`unknown model command argument kind: ${spelled}`);
  return { kind: { fileIn: folders }, optional };
}

/** A plan or export command: `node <path>`, the path relative and inside the repository, run from the trusted copy. */
function nodeCommand(value: unknown, where: string): string {
  const path = typeof value === "string" && value.startsWith("node ") ? value.slice("node ".length) : null;
  if (path === null || !plainPath(path)) fail(`${where} must be node and a relative path inside the repository: ${JSON.stringify(value)}`);
  return value as string;
}

/** The script a plan or export command runs: its path after `node `. */
export const commandScript = (command: string): string => command.slice("node ".length);

function modelCommand(value: unknown): ModelCommand {
  const command = object(value, "a model command", ["run", "args"]);
  if (!plainPath(command.run)) fail(`model command is not a relative path inside the repository: ${JSON.stringify(command.run)}`);
  if (!Array.isArray(command.args)) fail("a model command's args must be a list");
  const args = command.args.map(argKind);
  if (args.some((arg, index) => !arg.optional && args.slice(0, index).some((before) => before.optional))) fail(`a required argument follows an optional one in ${command.run}`);
  return { run: command.run as string, args };
}

function keyRule(name: string, value: unknown): PackageJsonKeyRule {
  const where = `packageJsonKeys.${name}`;
  const type = (value as Json | null)?.type;
  if (type === "repository") {
    const rule = object(value, where, ["type", "repo"]);
    if (typeof rule.repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(rule.repo)) fail(`${where}.repo must be owner/name`);
    return { type, repo: rule.repo };
  }
  if (type !== "string-list") fail(`${where} has an unknown type: ${JSON.stringify(type)}`);
  const rule = object(value, where, ["type", "maxItems", "itemLength"]);
  const within = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
  const [min, max] = Array.isArray(rule.itemLength) && rule.itemLength.length === 2 ? rule.itemLength : [];
  if (!within(rule.maxItems) || !within(min) || !within(max) || min > max) fail(`${where} needs maxItems and itemLength [min, max] between 1 and 1000`);
  return { type, maxItems: rule.maxItems as number, itemLength: [min, max] };
}

function packageJsonKeys(value: unknown): Record<string, PackageJsonKeyRule> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("packageJsonKeys must be an object");
  return Object.fromEntries(Object.entries(value).map(([name, rule]) => [name, keyRule(name, rule)]));
}

/** The env pairs: each name the skill's name in capitals and an underscore first (RELEASE_PREP_ for release-prep). */
function env(value: unknown, skill: string): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("env must be an object");
  const prefix = `${skill.toUpperCase().replaceAll("-", "_")}_`;
  for (const [key, name] of Object.entries(value)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || typeof name !== "string" || !ENV_NAME.test(name) || RESERVED_ENV.test(name) || !name.startsWith(prefix) || name === prefix) fail(`env.${key} must name a variable the task may set, starting ${prefix}`);
  }
  return value as Record<string, string>;
}

function comment(value: unknown): TaskConfig["comment"] {
  const block = object(value, "comment", ["marker", "state"]);
  if (typeof block.marker !== "string" || !NAME.test(block.marker) || block.marker.includes("--")) fail(`comment.marker must be a lowercase name with no "--": ${JSON.stringify(block.marker)}`);
  const state = list(block.state, "comment.state", (name) => typeof name === "string" && NAME.test(name) && !name.includes("--") && !["digest", "run"].includes(name));
  return { marker: block.marker, state };
}

function subject(value: unknown, state: string[]): string {
  const template = text(object(value, "commit", ["subject"]).subject, "commit.subject");
  for (const [, name = ""] of template.matchAll(SUBJECT_FIELD)) if (!state.includes(name)) fail(`commit.subject names ${name}, which comment.state does not list`);
  return template;
}

/** The task file `markdown` holds, checked: throws an Error naming the first problem. */
export function parseTaskConfig(markdown: string): TaskConfig {
  const blocks = [...markdown.matchAll(BLOCK)];
  if (blocks.length !== 1) fail(`needs exactly one \`\`\`json reviewer-task block, found ${blocks.length}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(blocks[0]?.[1] ?? "");
  } catch (error) {
    fail(`the block is not JSON: ${(error as Error).message}`);
  }
  const top = object(parsed, "the block", ["skill", "target", "editablePaths", "packageJsonKeys", "writable", "commands", "env", "comment", "commit"]);
  const skill = text(top.skill, "skill", NAME);
  const target = object(top.target, "target", ["branch", "baseAuthor"]);
  const writable = object(top.writable, "writable", ["files", "folders", "subagentFolders"]);
  const commands = object(top.commands, "commands", ["plan", "export", "model"]);
  if (!Array.isArray(commands.model)) fail("commands.model must be a list");
  const theComment = comment(top.comment);
  return {
    skill,
    target: { branch: text(target.branch, "target.branch", /^(?!.*\.\.)[A-Za-z0-9._/-]+$/), baseAuthor: text(target.baseAuthor, "target.baseAuthor") },
    editablePaths: list(top.editablePaths, "editablePaths", plainGlob),
    packageJsonKeys: packageJsonKeys(top.packageJsonKeys),
    writable: {
      files: list(writable.files, "writable", plainSegment),
      folders: list(writable.folders, "writable", plainSegment),
      subagentFolders: list(writable.subagentFolders, "writable", plainSegment),
    },
    commands: { plan: nodeCommand(commands.plan, "commands.plan"), export: nodeCommand(commands.export, "commands.export"), model: commands.model.map(modelCommand) },
    env: env(top.env, skill),
    comment: theComment,
    commit: { subject: subject(top.commit, theComment.state) },
  };
}

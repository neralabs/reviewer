// Pins on task.yml and run-task.sh that stand in for reviewer-model-read-only, which leaves these two files out: the
// task's model writes files and runs the task file's commands, so what holds it is the tool list, dontAsk, the guard
// hook, the setting sources and which job holds which token (docs/task.md).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../../", import.meta.url).pathname;
const workflow = readFileSync(`${root}.github/workflows/task.yml`, "utf8");
const script = readFileSync(`${root}scripts/run-task.sh`, "utf8");

/** The text of job `name`: from its key under `jobs:` to the next job's key or the end. */
function job(name: string): string {
  const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
  const start = jobs.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `no job ${name}`);
  const next = jobs.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? jobs.slice(start) : jobs.slice(start, start + 1 + next);
}

/** The permissions block of a job, as `name: level` lines. */
const permissions = (text: string) => /\n {4}permissions:\n((?: {6}[a-z-]+: [a-z]+\n)+)/.exec(text)?.[1]?.trim().split(/\n\s*/) ?? [];

/** Every step of `text` with its name, as the steps appear. */
const steps = (text: string) => text.split(/\n {6}- /).slice(1);

/** The body of each step's `run:` in `text`, a one-line run or a block (a job's `run` output is not a step). */
function runs(text: string): string[] {
  const bodies: string[] = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const run = /^( {8,}|\s*- )run: ?(.*)$/.exec(line);
    if (!run) return;
    if (!/^[|>]/.test(run[2] ?? "")) return void bodies.push(run[2] ?? "");
    const indent = (run[1] ?? "").length;
    const block: string[] = [];
    for (const next of lines.slice(index + 1)) {
      if (next.trim() !== "" && next.length - next.trimStart().length <= indent) break;
      block.push(next);
    }
    bodies.push(block.join("\n"));
  });
  return bodies;
}

test("the agent job reads and assumes the model's role; the push job has no id-token", () => {
  assert.deepEqual(permissions(job("agent")).sort(), ["actions: read", "contents: read", "id-token: write", "pull-requests: read"]);
  assert.deepEqual(permissions(job("push")).sort(), ["contents: read", "pull-requests: read"]);
  assert.match(workflow, /\npermissions: \{\}\n/);
});

test("the model's role session lasts as long as the agent job may run", () => {
  const agent = job("agent");
  const minutes = Number(/\n {4}timeout-minutes: (\d+)\n/.exec(agent)?.[1]);
  const assume = steps(agent).find((step) => step.includes("configure-aws-credentials")) ?? "";
  const seconds = Number(/role-duration-seconds: (\d+)\n/.exec(assume)?.[1]);
  assert.ok(seconds >= minutes * 60, `a ${seconds}s session ends before the job's ${minutes} minutes do`);
});

test("only the push job mints a token that writes, and for the caller repository only", () => {
  assert.doesNotMatch(job("agent"), /create-github-app-token|permission-contents: write/);
  const mint = steps(job("push")).find((step) => step.includes("create-github-app-token")) ?? "";
  assert.match(mint, /permission-contents: write/);
  assert.match(mint, /permission-pull-requests: write/);
  assert.match(mint, /repositories: \$\{\{ github\.event\.repository\.name \}\}/);
  assert.equal(workflow.match(/create-github-app-token/g)?.length, 1);
});

test("the push job runs only Reviewer's code, never the caller's or the trusted copy", () => {
  const push = job("push");
  assert.doesNotMatch(push, /TASK_TRUSTED|task-trusted|plan_script|export_script/);
  const checkouts = steps(push).filter((step) => step.includes("actions/checkout"));
  assert.equal(checkouts.length, 1);
  assert.match(checkouts[0] ?? "", /repository: neralabs\/reviewer/);
});

test("no job inherits secrets, and the only secret is the app's key, in the push job", () => {
  assert.doesNotMatch(workflow, /secrets: inherit/);
  assert.deepEqual([...new Set(workflow.match(/secrets\.[A-Z_]+/g))], ["secrets.REVIEWER_APP_PRIVATE_KEY"]);
  assert.doesNotMatch(job("agent"), /secrets\./);
});

test("no run: line interpolates an expression: every value reaches a command through env", () => {
  for (const body of runs(workflow)) assert.doesNotMatch(body, /\$\{\{/, body);
  const push = steps(job("push")).find((step) => step.includes("cli.ts task-push")) ?? "";
  for (const name of ["APP_TOKEN", "GITHUB_TOKEN", "TASK_FILE", "TASK_RUN", "TASK_NOTE", "TASK_STATE", "TASK_RESULT", "TASK_PULL", "TASK_HEAD"]) {
    assert.match(push, new RegExp(`\\n {10}${name}: \\$\\{\\{`), name);
  }
});

test("the agent job names the task's folders before task-start reads the task file from TASK_WORK", () => {
  const names = steps(job("agent")).map((step) => step.split("\n")[0] ?? "");
  const folders = names.findIndex((name) => /Name the task's folders/.test(name));
  const start = steps(job("agent")).findIndex((step) => step.includes("cli.ts task-start"));
  assert.ok(folders !== -1 && start > folders, JSON.stringify(names));
});

test("the probe runs after Claude Code is installed and before the agent job holds the model's credentials", () => {
  const names = steps(job("agent")).map((step) => step.split("\n")[0] ?? "");
  const at = (pattern: RegExp) => names.findIndex((name) => pattern.test(name));
  const install = at(/Install Claude Code/);
  const probe = at(/Prove the work tree's \.claude\/ loads nothing/);
  const role = at(/Assume the model's role/);
  assert.ok(install !== -1 && probe > install && role > probe, JSON.stringify(names));
  assert.match(steps(job("agent"))[probe] ?? "", /run-task\.sh probe/);
});

test("run-task.sh runs Claude Code with the task's tools, dontAsk, no MCP and no project sources", () => {
  assert.match(script, /--permission-mode dontAsk/);
  assert.match(script, /--permission-prompts none/);
  assert.match(script, /--strict-mcp-config/);
  assert.match(script, /--disallowedTools "WebFetch,WebSearch[^"]*"/);
  assert.match(script, /--tools "Read,Grep,Glob,Write,Edit,Agent,SendMessage,Bash"/);
  assert.equal(script.match(/--tools /g)?.length, 1);
  assert.doesNotMatch(script, /dangerously-skip-permissions|bypassPermissions|acceptEdits/);
  // Claude Code loads skills and agents from every --add-dir's .claude/; with no project source it loads none, and
  // the task's skill and agents come from the trusted copy as a plugin and as --agents.
  assert.match(script, /--setting-sources user\b/);
  assert.match(script, /--plugin-dir "\$plugin"/);
  assert.match(script, /--agents "\$agents"/);
  assert.match(script, /cp -R "\$TASK_TRUSTED\/\.claude\/skills\/\$TASK_SKILL"/);
  assert.match(script, /task-agents "\$TASK_TRUSTED\/\.claude\/agents"/);
  assert.match(script, /"\/task:\$TASK_SKILL \$TASK_OUT"/);
});

test("run-task.sh's settings hold the guard hook, which blocks a call when it fails", () => {
  assert.match(script, /task-guard \|\| exit 2/);
  assert.match(script, /onFailure: "block"/);
  assert.match(script, /matcher: "\*"/);
  for (const deny of ["WebFetch", "WebSearch", "Read(//proc/**)", "Read(~/.aws/**)", "Read(~/.ssh/**)", "Read(~/.config/**)", "Read(~/.claude/**)"]) {
    assert.ok(script.includes(`"${deny}"`), deny);
  }
});

test("run-task.sh's settings turn off the plugins Claude Code ships, which the probe would refuse", () => {
  // Claude Code 2.1.295 and later load these with --setting-sources user; the probe's settings are these settings
  // plus its hook, so the probe and the run load the same plugins, and a new built-in plugin still stops the run.
  const settings = script.slice(script.indexOf('settings="$temp/task-settings.json"'), script.indexOf('>"$settings"'));
  assert.match(settings, /enabledPlugins: \{ "cc-plugin-agents-md@builtin": false, "cc-plugin-plugin-authoring@builtin": false \}/);
  assert.match(script, /jq [^\n]*"\$settings" >"\$temp\/task-probe-settings\.json"/);
  assert.match(script, /select\(\.name != "task"\) \| "the plugin \\\(\.name\) loaded"/);
});

test("run-task.sh drops the job's OIDC request variables before Claude Code starts", () => {
  assert.match(script, /unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN/);
  assert.ok(script.indexOf("unset ACTIONS_ID_TOKEN_REQUEST_URL") < script.indexOf('claude -p "/task:'));
});

test("reviewer_ref is required, with no default: the push job runs Reviewer's code at it with a token that writes", () => {
  const input = /\n {6}reviewer_ref:\n((?: {8}.*\n)+)/.exec(workflow)?.[1] ?? "";
  assert.match(input, /required: true/);
  assert.doesNotMatch(input, /default:/);
});

test("the probe starts Claude Code in a canary folder with its own .claude/, as the run starts it in the work tree", () => {
  const probe = script.slice(script.indexOf('if [[ "$mode" == probe ]]'), script.indexOf("\nfi\n", script.indexOf('if [[ "$mode" == probe ]]')));
  // The run's working directory is where Claude Code reads a project .claude/ from, so the probe's working directory
  // is the canary; the work tree's own files never load during the probe.
  assert.match(probe, /\(cd "\$canary" && env -i /);
  assert.doesNotMatch(probe, /cd "\$TASK_WORK"/);
  assert.match(probe, /--add-dir "\$added"/);
  assert.match(probe, /for dir in "\$canary" "\$added"; do/);
  assert.match(probe, /"\$dir\/\.claude\/settings\.json"/);
});

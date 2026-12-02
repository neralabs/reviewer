import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseTaskConfig } from "../src/task-config.ts";
import { allowRules, toolRefusal, within } from "../src/task-guard.ts";
import { RELEASE_PREP, taskMarkdown } from "./task-fixture.ts";

// Ported from rerail's tool-guard tests (test/scripts/release-prep-model.test.mjs, "toolRefusal"), with the forms read
// from release prep's task file and the stable tree inside the run folder, as the task contract puts it.
const config = parseTaskConfig(taskMarkdown(RELEASE_PREP));
const roots = { work: "/w/repo", out: "/t/out", trusted: "/t/trusted" };
const refusal = (tool: string, input: Record<string, unknown>, subagent = false) => toolRefusal({ tool, input, roots, real: (path) => path, subagent, config });
const bash = (command: string) => refusal("Bash", { command });
const sha = "a".repeat(40);

test("lets through exactly the task file's model commands, from the trusted copy, with arguments of their kinds", () => {
  assert.equal(bash("node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/pr-12.json /t/out/undo/pr-12.json"), null);
  assert.equal(bash("node /t/trusted/scripts/release/prep/apply.mjs /t/out/undo/pr-12.json"), null);
  assert.equal(bash(`node /t/trusted/scripts/release/prep/notes-check.mjs ${sha} /t/out`), null);
  assert.equal(bash(`node /t/trusted/scripts/release/core-changelog-check.mjs ${sha} /w/repo`), null);
});

test("refuses every other command, a script from the work tree, and arguments that leave their kind or carry shell syntax", () => {
  for (const command of [
    "echo $AWS_BEARER_TOKEN_BEDROCK",
    "cat /proc/self/environ",
    "git log -1",
    "node -e 1",
    "node scripts/release/prep/apply.mjs /t/out/edits/a.json",
    "node /w/repo/scripts/release/prep/apply.mjs /t/out/edits/a.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/../etc/a.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /w/repo/a.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/a.txt",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/a.json /t/out/b.json /t/out/c.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/context/a.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/a.json /t/out/plan.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/a.json /t/out/edits/b.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/a.json /t/out/context/entries.md",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/a.json; echo x",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/a.json > /t/out/undo/b.json",
    "node /t/trusted/scripts/release/prep/apply.mjs  /t/out/edits/a.json",
    "node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/a.json | sh",
    "node /t/trusted/scripts/release/prep/apply.mjs $(id)",
    "node /t/trusted/scripts/release/prep/apply.mjs",
    "node /t/trusted/scripts/release/prep/notes-check.mjs --output=/x",
    `node /t/trusted/scripts/release/core-changelog-check.mjs ${sha} /t/out/stable`,
    `node /t/trusted/scripts/release/core-changelog-check.mjs ${sha}`,
    `node /t/trusted/scripts/release/prep/notes-check.mjs ${sha} /t/out\nid`,
    `node /t/trusted/scripts/release/prep/notes-check.mjs ${"a".repeat(39)} /t/out`,
    `node /t/trusted/scripts/release/prep/notes-check.mjs ${sha} /w/repo`,
  ]) {
    assert.notEqual(bash(command), null, command);
  }
});

test("resolves a model command's arguments through symbolic links", () => {
  const real = (path: string) => (path === "/t/link" ? "/t/out" : path.replace("/t/linked-edits", "/elsewhere"));
  const through = (command: string) => toolRefusal({ tool: "Bash", input: { command }, roots, real, subagent: false, config });
  assert.equal(through(`node /t/trusted/scripts/release/prep/notes-check.mjs ${sha} /t/link`), null);
  assert.notEqual(through("node /t/trusted/scripts/release/prep/apply.mjs /t/linked-edits/a.json"), null);
});

test("lets the file tools read the work tree and the run's folder, the stable tree in it, and nothing else", () => {
  assert.equal(refusal("Read", { file_path: "/w/repo/README.md" }), null);
  assert.equal(refusal("Read", { file_path: "/t/out/context/commits.md" }), null);
  assert.equal(refusal("Read", { file_path: "/t/out/stable/docs/a.md" }), null);
  for (const path of ["/proc/self/environ", "/w/repo/../other/x", "/t/trusted/scripts/x.mjs", "/home/runner/.aws/credentials"]) {
    assert.notEqual(refusal("Read", { file_path: path }), null, path);
  }
  assert.equal(refusal("Grep", { pattern: "x" }), null);
  assert.equal(refusal("Grep", { pattern: "x", path: "/t/out/context" }), null);
  assert.notEqual(refusal("Grep", { pattern: "x", path: "/home/runner" }), null);
  assert.notEqual(refusal("Grep", { pattern: "x", glob: "/proc/**" }), null);
  assert.equal(refusal("Glob", { pattern: "docs/**/*.md" }), null);
  assert.notEqual(refusal("Glob", { pattern: "/proc/*/environ" }), null);
  assert.notEqual(refusal("Glob", { pattern: "../../**" }), null);
});

test("lets the file tools write only the model's own files in the run's folder", () => {
  for (const path of ["edits/pr-12.json", "findings/pr-12.json", "undo/pr-12.json", "stale/1.json", "status.md", "baseline.md"]) {
    assert.equal(refusal("Write", { file_path: `/t/out/${path}` }), null, path);
  }
  assert.equal(refusal("Edit", { file_path: "/t/out/status.md" }), null);
  for (const path of ["task.json", "plan.json", "context/x", "context/entries.md", "stable/README.md", "edits", "findingsx/a.json"]) {
    assert.notEqual(refusal("Write", { file_path: `/t/out/${path}` }), null, path);
  }
  for (const path of ["/w/repo/CHANGELOG.md", "/t/trusted/scripts/release/prep/apply.mjs", "/t/trusted/new.mjs", "/t/export/push.json"]) {
    for (const tool of ["Write", "Edit", "MultiEdit"]) assert.notEqual(refusal(tool, { file_path: path }), null, `${tool} ${path}`);
  }
  assert.notEqual(refusal("NotebookEdit", { notebook_path: "/w/repo/a.ipynb" }), null);
});

test("lets a subagent write only its own folders, and the main agent its files as before", () => {
  for (const path of ["findings/entry-1-6.json", "edits/entry-1-6.json"]) {
    assert.equal(refusal("Write", { file_path: `/t/out/${path}` }, true), null, path);
    assert.equal(refusal("Edit", { file_path: `/t/out/${path}` }, true), null, path);
  }
  for (const path of ["status.md", "baseline.md", "undo/pr-12-12.json", "stale/1.json", "plan.json", "findings", "edits"]) {
    assert.notEqual(refusal("Write", { file_path: `/t/out/${path}` }, true), null, path);
  }
  assert.notEqual(refusal("Write", { file_path: "/w/repo/CHANGELOG.md" }, true), null);
});

test("refuses a path the tool would read differently than the guard: home-relative, with a variable, or relative", () => {
  for (const path of ["~/x", "~root/x", "$HOME/x", "/w/repo/$HOME", "x", "./docs/a.md", "docs/a.md"]) {
    for (const [tool, input] of [["Read", { file_path: path }], ["Write", { file_path: path }], ["Edit", { file_path: path }], ["Grep", { pattern: "x", path }], ["Glob", { pattern: "*.md", path }]] as const) {
      assert.notEqual(refusal(tool, input), null, `${tool} ${path}`);
    }
  }
  for (const pattern of ["~/x/*", "~root/*", "$HOME/*", "docs/$X/*"]) {
    assert.notEqual(refusal("Glob", { pattern }), null, pattern);
    assert.notEqual(refusal("Grep", { pattern: "x", glob: pattern }), null, pattern);
  }
});

test("checks every path field a call carries, not only the one its tool reads", () => {
  assert.notEqual(refusal("Grep", { pattern: "x", file_path: "/w/repo/a.md", path: "/home/runner" }), null);
  assert.notEqual(refusal("Read", { file_path: "/w/repo/a.md", path: "/proc/self" }), null);
  assert.notEqual(refusal("Write", { file_path: "/t/out/status.md", notebook_path: "/w/repo/a.ipynb" }), null);
  assert.notEqual(refusal("Edit", { file_path: "/t/out/status.md", path: "/w/repo/CHANGELOG.md" }), null);
});

test("refuses a path with a `.` or `..` segment or a doubled slash, which a link could take elsewhere than it reads", () => {
  for (const path of ["/w/repo/sub/../a.md", "/w/repo/./a.md", "/w/repo//a.md", "/t/out/findings/../status.md"]) {
    assert.notEqual(refusal("Read", { file_path: path }), null, path);
    assert.notEqual(refusal("Write", { file_path: path }), null, path);
  }
  assert.notEqual(bash("node /t/trusted/scripts/release/prep/apply.mjs /t/out/edits/x/../a.json"), null);
  assert.notEqual(bash(`node /t/trusted/scripts/release/prep/notes-check.mjs ${sha} /t/out/.`), null);
});

test("refuses the network tools and every tool it does not know, and lets the ones that run nothing through", () => {
  for (const tool of ["WebFetch", "WebSearch", "BashOutput", "Monitor", "mcp__x__y", "PowerShell"]) assert.notEqual(refusal(tool, {}), null, tool);
  for (const tool of ["Agent", "Task", "SendMessage", "ToolSearch", "TodoWrite", "Skill"]) assert.equal(refusal(tool, { prompt: "x" }), null, tool);
});

test("refuses everything when a root is unset, so a guard started without its environment fails closed", () => {
  for (const missing of ["work", "out", "trusted"] as const) {
    const unset = { ...roots, [missing]: "" };
    assert.notEqual(toolRefusal({ tool: "Agent", input: {}, roots: unset, real: (path) => path, subagent: false, config }), null, missing);
  }
});

test("within is true for the root and paths under it, never for a sibling that shares its prefix", () => {
  assert.equal(within("/t/out", "/t/out"), true);
  assert.equal(within("/t/out/a", "/t/out"), true);
  assert.equal(within("/t/outside", "/t/out"), false);
  assert.equal(within("/t/out/a", ""), false);
});

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

test("the task-guard command exits 2 on a refusal and on input it cannot read, 0 on an allowed call", () => {
  const folder = mkdtempSync(join(tmpdir(), "task-guard-"));
  try {
    for (const name of ["work", "out", "trusted"]) mkdirSync(join(folder, name));
    writeFileSync(join(folder, "task-file.md"), taskMarkdown(RELEASE_PREP));
    const env = { ...process.env, TASK_CONFIG: join(folder, "task-file.md"), TASK_WORK: join(folder, "work"), TASK_OUT: join(folder, "out"), TASK_TRUSTED: join(folder, "trusted") };
    const hook = (input: unknown, extra: Record<string, string> = {}) => spawnSync(process.execPath, [cli, "task-guard"], { input: typeof input === "string" ? input : JSON.stringify(input), env: { ...env, ...extra }, encoding: "utf8" }).status;
    assert.equal(hook({ tool_name: "Bash", tool_input: { command: "echo $AWS_SECRET_ACCESS_KEY" } }), 2);
    assert.equal(hook({ tool_name: "Read", tool_input: { file_path: "/proc/self/environ" } }), 2);
    assert.equal(hook({ tool_name: "Write", tool_input: { file_path: join(folder, "out", "status.md") } }), 0);
    assert.equal(hook({ agent_id: "a1", tool_name: "Write", tool_input: { file_path: join(folder, "out", "status.md") } }), 2);
    assert.equal(hook({ agent_id: "a1", tool_name: "Write", tool_input: { file_path: join(folder, "out", "findings", "pr-1.json") } }), 0);
    assert.equal(hook("not the hook's input"), 2);
    assert.equal(hook({ tool_name: "Agent", tool_input: {} }, { TASK_CONFIG: join(folder, "missing.md") }), 2);
    // A link in the run folder to a file that does not exist yet, outside it: writing it would create that file.
    symlinkSync(join(folder, "elsewhere", "x.md"), join(folder, "out", "baseline.md"));
    assert.equal(hook({ tool_name: "Write", tool_input: { file_path: join(folder, "out", "baseline.md") } }), 2);
    mkdirSync(join(folder, "out", "findings"));
    symlinkSync(join(folder, "out", "findings", "loop"), join(folder, "out", "findings", "loop2"));
    symlinkSync(join(folder, "out", "findings", "loop2"), join(folder, "out", "findings", "loop"));
    assert.equal(hook({ tool_name: "Write", tool_input: { file_path: join(folder, "out", "findings", "loop") } }), 2);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("allowRules: the rules dontAsk needs, from the task file's writable files and folders and model commands", () => {
  const rules = allowRules(parseTaskConfig(taskMarkdown(RELEASE_PREP)), { work: "/w", out: "/o", trusted: "/t" });
  assert.deepEqual(rules, [
    "Read(//w/**)",
    "Read(//o/**)",
    "Edit(//o/baseline.md)",
    "Edit(//o/status.md)",
    "Edit(//o/findings/**)",
    "Edit(//o/edits/**)",
    "Edit(//o/undo/**)",
    "Edit(//o/stale/**)",
    "Bash(node /t/scripts/release/prep/apply.mjs:*)",
    "Bash(node /t/scripts/release/prep/notes-check.mjs:*)",
    "Bash(node /t/scripts/release/core-changelog-check.mjs:*)",
    "Agent",
    "SendMessage",
  ]);
  assert.throws(() => allowRules(parseTaskConfig(taskMarkdown(RELEASE_PREP)), { work: "/w", out: "/o, Bash(*)", trusted: "/t" }), /root/);
});

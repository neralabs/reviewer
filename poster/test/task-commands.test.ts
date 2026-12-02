import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHub } from "../src/github.ts";
import { parseTaskConfig } from "../src/task-config.ts";
import { planOutputs, resultOutputs, taskStart } from "../src/task-commands.ts";
import { RELEASE_PREP, taskMarkdown } from "./task-fixture.ts";

const markdown = taskMarkdown(RELEASE_PREP);
const config = parseTaskConfig(markdown);
const repo = { owner: "neralabs", repo: "rerail" };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const RUNS = "/repos/neralabs/rerail/actions/workflows/release-prep.yml/runs?branch=main&status=success&per_page=20";

/** A GitHub client answering for one open Release pull request (or `pulls`), and the caller workflow's runs and artifacts. */
function fakeGitHub(args: { pulls?: unknown[]; runs?: unknown[]; artifacts?: Record<number, unknown[]> } = {}) {
  const paths: string[] = [];
  const gh = new GitHub("token");
  gh.request = async <T>(method: string, path: string): Promise<T> => {
    assert.equal(method, "GET");
    paths.push(path);
    if (path === "/repos/neralabs/rerail") return { default_branch: "main" } as T;
    if (path === `/repos/neralabs/rerail/pulls?state=open&head=${encodeURIComponent("neralabs:changeset-release/main")}`) return (args.pulls ?? [{ number: 1099, head: { sha: SHA } }]) as T;
    if (path === RUNS) return { workflow_runs: args.runs ?? [] } as T;
    const run = /^\/repos\/neralabs\/rerail\/actions\/runs\/(\d+)\/artifacts\?name=task-kept$/.exec(path);
    if (run) return { artifacts: args.artifacts?.[Number(run[1])] ?? [] } as T;
    throw new Error(`unexpected GET ${path}`);
  };
  return { gh, paths };
}

const start = (gh: GitHub, inputsJson = "{}") => taskStart({ gh, repo, markdown, inputsJson, workflowRef: "neralabs/rerail/.github/workflows/release-prep.yml@refs/heads/main" });
const run = (id: number, fullName = "neralabs/rerail") => ({ id, head_repository: { full_name: fullName } });

test("taskStart: the pull request, its head, the newest successful run with an unexpired task-kept, and the scripts", async () => {
  const { gh } = fakeGitHub({ runs: [run(30), run(20, "fork/rerail"), run(10)], artifacts: { 30: [{ expired: true }], 20: [{ expired: false }], 10: [{ expired: false }] } });
  const { outputs, env } = await start(gh, JSON.stringify({ full: true, promote: "0.2.4" }));
  assert.deepEqual(outputs, { pull: "1099", head: SHA, previous_run: "10", branch: "changeset-release/main", plan_script: "scripts/release/prep/plan.mjs", export_script: "scripts/release/prep/export.mjs", skill: "release-prep" });
  assert.deepEqual(env, { RELEASE_PREP_FULL: "true", RELEASE_PREP_ENTRIES: "", RELEASE_PREP_PROMOTE: "0.2.4" });
});

test("taskStart: no open pull request leaves pull, head and previous_run empty and looks for no run", async () => {
  const { gh, paths } = fakeGitHub({ pulls: [] });
  const { outputs } = await start(gh);
  assert.equal(outputs.pull, "");
  assert.equal(outputs.head, "");
  assert.equal(outputs.previous_run, "");
  assert.ok(!paths.includes(RUNS));
});

test("taskStart: no run kept a set, so previous_run is empty", async () => {
  const { gh } = fakeGitHub({ runs: [run(30)] });
  assert.equal((await start(gh)).outputs.previous_run, "");
});

test("taskStart refuses inputs the task file does not name, and values that are not one plain line", async () => {
  const { gh } = fakeGitHub();
  for (const [inputs, reason] of [
    ["[]", /inputs_json/],
    ["{x", /inputs_json/],
    [JSON.stringify({ nope: "x" }), /nope/],
    [JSON.stringify({ promote: "a\nb" }), /promote/],
    [JSON.stringify({ promote: { a: 1 } }), /promote/],
    [JSON.stringify({ promote: "x".repeat(1001) }), /promote/],
  ] as const) {
    await assert.rejects(start(gh, inputs), reason, inputs);
  }
});

test("taskStart refuses a workflow ref from another repository", async () => {
  const { gh } = fakeGitHub();
  await assert.rejects(taskStart({ gh, repo, markdown, inputsJson: "{}", workflowRef: "other/repo/.github/workflows/x.yml@refs/heads/main" }), /workflow/);
});

test("planOutputs: the checked plan as step outputs, maxTurns defaulting to the input", () => {
  const plan = { run: "model", note: "", state: { through: SHA, pr: "1099" } };
  assert.deepEqual(planOutputs(JSON.stringify(plan), config, 800), { run: "model", note: "", state: JSON.stringify(plan.state), max_turns: "800" });
  assert.equal(planOutputs(JSON.stringify({ ...plan, maxTurns: 200 }), config, 800).max_turns, "200");
  assert.throws(() => planOutputs(JSON.stringify({ ...plan, run: "push" }), config, 800), /run/);
});

test("resultOutputs: result.json checked against the plan's state, as one JSON output", () => {
  const result = { state: { stable: "0.2.4" }, notes: ["- Some pull requests were not fully checked."] };
  assert.deepEqual(resultOutputs(JSON.stringify(result), config, { through: SHA }), { result: JSON.stringify(result) });
  assert.deepEqual(JSON.parse(resultOutputs(JSON.stringify({ state: {} }), config, {}).result ?? ""), { state: {}, notes: [] });
  for (const [value, reason] of [
    [{ state: { through: "x -->" } }, /through/],
    [{ state: {}, notes: "x" }, /notes/],
    [{ state: {}, notes: [7] }, /notes/],
    [{ state: {}, extra: 1 }, /extra/],
    [{ state: {}, notes: ["x".repeat(70_000)] }, /too long/],
  ] as const) {
    assert.throws(() => resultOutputs(JSON.stringify(value), config, {}), reason, JSON.stringify(value).slice(0, 80));
  }
  assert.throws(() => resultOutputs("[", config, {}), /result\.json/);
});

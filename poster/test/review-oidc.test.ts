// run-claude.sh's Bedrock auth (REVIEWER_BEDROCK_AUTH: role through OIDC, or key for Dependabot's runs), and the pins
// in review.yml that choose it (docs/security-model.md).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = new URL("../../", import.meta.url).pathname;
const workflow = readFileSync(`${root}.github/workflows/review.yml`, "utf8");

/** Runs run-claude.sh with `claude` stubbed to write its environment; returns the exit code, stdout and that environment. */
function runClaude(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "run-claude-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "context"));
  writeFileSync(join(dir, "context/prompt.md"), "Review.\n");
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env bash\nenv >"${join(dir, "claude-env")}"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const result = spawnSync("bash", [join(root, "scripts/run-claude.sh")], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, MODEL: "m", MAX_BUDGET_USD: "1", GITHUB_STEP_SUMMARY: join(dir, "summary"), ...env },
  });
  let seen: Record<string, string> | null = null;
  try {
    seen = Object.fromEntries(readFileSync(join(dir, "claude-env"), "utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  } catch {
    seen = null;
  }
  return { status: result.status, out: result.stdout + result.stderr, seen };
}

const ROLE = { AWS_ACCESS_KEY_ID: "ASIAIOSFODNN7EXAMPLE", AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "session" };

test("run-claude.sh refuses role auth without credentials or a region", () => {
  const missing = runClaude({ REVIEWER_PROVIDER: "bedrock", REVIEWER_BEDROCK_AUTH: "role", AWS_REGION: "us-east-1" });
  assert.equal(missing.status, 1);
  assert.match(missing.out, /role credentials/);
  assert.equal(missing.seen, null);
  const region = runClaude({ REVIEWER_PROVIDER: "bedrock", REVIEWER_BEDROCK_AUTH: "role", ...ROLE });
  assert.equal(region.status, 1);
  assert.match(region.out, /aws_region/);
});

test("run-claude.sh refuses key auth without the key, and an auth that is neither", () => {
  const key = runClaude({ REVIEWER_PROVIDER: "bedrock", REVIEWER_BEDROCK_AUTH: "key", AWS_REGION: "us-east-1" });
  assert.equal(key.status, 1);
  assert.match(key.out, /REVIEWER_BEDROCK_API_KEY/);
  const neither = runClaude({ REVIEWER_PROVIDER: "bedrock", REVIEWER_BEDROCK_AUTH: "", AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "ABSK" });
  assert.equal(neither.status, 1);
  assert.match(neither.out, /REVIEWER_BEDROCK_AUTH/);
});

test("run-claude.sh with role auth never passes the key or the OIDC request variables on", () => {
  const { seen } = runClaude({
    REVIEWER_PROVIDER: "bedrock", REVIEWER_BEDROCK_AUTH: "role", AWS_REGION: "us-east-1", ...ROLE,
    AWS_BEARER_TOKEN_BEDROCK: "ABSKstray", ACTIONS_ID_TOKEN_REQUEST_URL: "https://x", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t",
  });
  assert.ok(seen, "claude did not start");
  assert.equal(seen.AWS_BEARER_TOKEN_BEDROCK, undefined);
  assert.equal(seen.ACTIONS_ID_TOKEN_REQUEST_URL, undefined);
  assert.equal(seen.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
  assert.equal(seen.AWS_ACCESS_KEY_ID, ROLE.AWS_ACCESS_KEY_ID);
  assert.equal(seen.CLAUDE_CODE_USE_BEDROCK, "1");
});

test("run-claude.sh with key auth passes the key and no role credentials", () => {
  const { seen } = runClaude({ REVIEWER_PROVIDER: "bedrock", REVIEWER_BEDROCK_AUTH: "key", AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "ABSKkey", ...ROLE });
  assert.ok(seen, "claude did not start");
  assert.equal(seen.AWS_BEARER_TOKEN_BEDROCK, "ABSKkey");
  for (const name of Object.keys(ROLE)) assert.equal(seen[name], undefined, name);
});

test("provider anthropic is unchanged, and no AWS variable reaches claude", () => {
  const { seen } = runClaude({ REVIEWER_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-x", AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "ABSK", ...ROLE });
  assert.ok(seen, "claude did not start");
  assert.equal(seen.ANTHROPIC_API_KEY, "sk-ant-x");
  assert.deepEqual(Object.keys(seen).filter((name) => name.startsWith("AWS_") || name === "CLAUDE_CODE_USE_BEDROCK"), []);
  assert.equal(runClaude({ REVIEWER_PROVIDER: "anthropic" }).status, 1);
});

/** The text of job `name` in review.yml. */
function job(name: string): string {
  const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
  const start = jobs.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `no job ${name}`);
  const next = jobs.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? jobs.slice(start) : jobs.slice(start, start + 1 + next);
}
const steps = (text: string) => text.split(/\n {6}- /).slice(1);

test("review.yml chooses key auth by actor alone, and assumes the role otherwise", () => {
  assert.match(workflow, /\n {6}aws_role_arn:\n[\s\S]*?default: ""/);
  assert.match(workflow, /\n {6}environment:\n[\s\S]*?default: ""/);
  for (const [name, model] of [["review", "Review"], ["rules-pass", "Rules pass"]] as const) {
    const text = job(name);
    assert.match(text, /\n {6}id-token: write\n/, name);
    assert.match(text, /\n {4}environment: \$\{\{ inputs\.environment \}\}\n/, name);
    const all = steps(text);
    const at = (pattern: RegExp) => all.findIndex((step) => pattern.test(step.split("\n")[0] ?? ""));
    const guard = at(/Check the model's role/);
    const role = at(/Assume the model's role/);
    const run = at(new RegExp(`^name: ${model}$`));
    assert.ok(guard !== -1 && role === guard + 1 && run > role, `${name}: ${JSON.stringify(all.map((s) => s.split("\n")[0]))}`);
    for (const step of [all[guard] ?? "", all[role] ?? ""]) {
      assert.match(step, /if: .*inputs\.provider == 'bedrock' && github\.actor != 'dependabot\[bot\]'/, name);
    }
    assert.match(all[guard] ?? "", /aws_role_arn is empty: set it to the role your environment trusts \(docs\/configuration\.md\)/);
    assert.match(all[role] ?? "", /uses: aws-actions\/configure-aws-credentials@v5/);
    assert.match(all[role] ?? "", /role-to-assume: \$\{\{ inputs\.aws_role_arn \}\}/);
    const step = all[run] ?? "";
    assert.match(step, /REVIEWER_BEDROCK_AUTH: \$\{\{ github\.actor == 'dependabot\[bot\]' && 'key' \|\| 'role' \}\}/, name);
    assert.match(step, /AWS_BEARER_TOKEN_BEDROCK: \$\{\{ inputs\.provider == 'bedrock' && github\.actor == 'dependabot\[bot\]' && secrets\.REVIEWER_BEDROCK_API_KEY \|\| '' \}\}/, name);
  }
  assert.equal(workflow.match(/secrets\.REVIEWER_BEDROCK_API_KEY/g)?.length, 2);
});

test("the caller template grants id-token: write, which review.yml's review and rules pass ask for", () => {
  const caller = readFileSync(`${root}templates/caller.yml`, "utf8");
  assert.match(caller, /\npermissions:\n(?: {2}[a-z-]+: [a-z]+\n)* {2}id-token: write\n/);
  assert.match(caller, /# aws_role_arn: \$\{\{ vars\.REVIEWER_AWS_ROLE_ARN \}\}/);
  assert.match(caller, /# environment: reviewer/);
});

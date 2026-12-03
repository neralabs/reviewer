import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgents, SUBAGENT_TOOLS, taskAgents } from "../src/agents.ts";

const AGENTS_DIR = new URL("../../agents", import.meta.url).pathname;

test("every agent the skill names is vendored, parses, and runs read-only", () => {
  const agents = buildAgents(AGENTS_DIR);
  for (const name of ["code-reviewer", "typescript-reviewer", "rust-reviewer", "python-reviewer", "security-reviewer", "silent-failure-hunter"]) {
    const agent = agents[name];
    assert.ok(agent, `${name} is missing`);
    assert.deepEqual(agent.tools, SUBAGENT_TOOLS);
    assert.match(agent.prompt, /There is no shell/);
  }
});

test("taskAgents keeps each agent as written: its tools, model and turn cap, with no review preamble", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-agents-"));
  writeFileSync(join(dir, "entry.md"), '---\nname: release-prep-entry\ndescription: "Release prep: checks a batch."\nmodel: sonnet\ntools: Read, Grep, Glob, Write\nmaxTurns: 100\n---\n\nYou check a batch.\n');
  writeFileSync(join(dir, "plain.md"), "---\nname: plain\ndescription: Plain.\n---\nPlain.\n");
  writeFileSync(join(dir, "README.md"), "Not an agent.\n");
  assert.deepEqual(taskAgents(dir), {
    plain: { description: "Plain.", prompt: "Plain." },
    "release-prep-entry": { description: "Release prep: checks a batch.", prompt: "You check a batch.", tools: ["Read", "Grep", "Glob", "Write"], model: "sonnet", maxTurns: 100 },
  });
  writeFileSync(join(dir, "plain.md"), "---\nname: plain\ndescription: Plain.\nmaxTurns: lots\n---\nPlain.\n");
  assert.throws(() => taskAgents(dir), /maxTurns/);
  rmSync(dir, { recursive: true, force: true });
});

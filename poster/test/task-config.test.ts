import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTaskConfig } from "../src/task-config.ts";

/** Release prep's task file (rerail's .github/release-prep.md), as the design gives it. */
export const RELEASE_PREP = {
  skill: "release-prep",
  target: { branch: "changeset-release/main", baseAuthor: "neralabs-ci[bot]" },
  editablePaths: ["CHANGELOG.md", "packs/*/CHANGELOG.md", "README.md", "packs/*/README.md", "context7.json", "docs/**/*.md", "!docs/rule-syntax/lib/**", "skills/**/*.md", "plugins/*/skills/**/*.md", "**/package.json"],
  packageJsonKeys: {
    keywords: { type: "string-list", maxItems: 20, itemLength: [1, 50] },
    repository: { type: "repository", repo: "neralabs/rerail" },
  },
  writable: { files: ["baseline.md", "status.md"], folders: ["findings", "edits", "undo", "stale"], subagentFolders: ["findings", "edits"] },
  commands: {
    plan: "node scripts/release/prep/plan.mjs",
    export: "node scripts/release/prep/export.mjs",
    model: [
      { run: "scripts/release/prep/apply.mjs", args: ["file-in:edits,undo", "file-in:undo?"] },
      { run: "scripts/release/prep/notes-check.mjs", args: ["sha", "out"] },
      { run: "scripts/release/core-changelog-check.mjs", args: ["sha", "work"] },
    ],
  },
  env: { full: "RELEASE_PREP_FULL", entries: "RELEASE_PREP_ENTRIES", promote: "RELEASE_PREP_PROMOTE" },
  comment: { marker: "release-prep", state: ["through", "stable", "entries-checked", "pr"] },
  commit: { subject: "Release prep through {through:10}" },
};

export const taskMarkdown = (block: unknown) => `# Release prep\n\nProse.\n\n\`\`\`json reviewer-task\n${JSON.stringify(block, null, 2)}\n\`\`\`\n`;

const changed = (change: (block: any) => void) => {
  const block = structuredClone(RELEASE_PREP) as any;
  change(block);
  return taskMarkdown(block);
};

test("parses release prep's task file", () => {
  const config = parseTaskConfig(taskMarkdown(RELEASE_PREP));
  assert.deepEqual(config.commands.model[0]?.args, [
    { kind: { fileIn: ["edits", "undo"] }, optional: false },
    { kind: { fileIn: ["undo"] }, optional: true },
  ]);
  assert.deepEqual(config.commands.model[2]?.args, [
    { kind: "sha", optional: false },
    { kind: "work", optional: false },
  ]);
  assert.equal(config.comment.marker, "release-prep");
  assert.equal(config.target.branch, "changeset-release/main");
  assert.deepEqual(config.writable.subagentFolders, ["findings", "edits"]);
});

test("refuses an unknown key", () => {
  assert.throws(() => parseTaskConfig(changed((block) => (block.skills = "x"))), /skills/);
  assert.throws(() => parseTaskConfig(changed((block) => (block.target.base = "x"))), /base/);
});

test("refuses a file with no block, and one with two blocks", () => {
  assert.throws(() => parseTaskConfig("# Nothing here\n"), /reviewer-task/);
  const once = taskMarkdown(RELEASE_PREP);
  assert.throws(() => parseTaskConfig(`${once}\n${once}`), /one/);
  assert.throws(() => parseTaskConfig("```json reviewer-task\n{not json\n```\n"), /JSON/);
});

test("refuses a writable folder that is not one plain segment", () => {
  for (const folder of ["../x", "a/b", "", "."]) {
    assert.throws(() => parseTaskConfig(changed((block) => (block.writable.folders = [folder]))), /writable/, folder);
  }
});

test("refuses a subject placeholder that is not a state name", () => {
  assert.throws(() => parseTaskConfig(changed((block) => (block.commit.subject = "Prep {nope:10}"))), /nope/);
});

test("refuses a model command that is not a relative path inside the repository", () => {
  for (const run of ["/bin/sh", "../x.mjs", "a b.mjs", "scripts/../../x.mjs"]) {
    assert.throws(() => parseTaskConfig(changed((block) => (block.commands.model[0].run = run))), /model command/, run);
  }
});

test("refuses an argument kind it does not know", () => {
  assert.throws(() => parseTaskConfig(changed((block) => (block.commands.model[1].args = ["text"]))), /argument/);
  assert.throws(() => parseTaskConfig(changed((block) => (block.commands.model[0].args = ["file-in:../x"]))), /argument/);
});

test("refuses a marker that could end an HTML comment", () => {
  for (const marker of ["a--b", "a>b", "A", ""]) {
    assert.throws(() => parseTaskConfig(changed((block) => (block.comment.marker = marker))), /marker/, marker);
  }
});

test("refuses an editable path that escapes or is absolute", () => {
  for (const path of ["/etc/x", "a/../b", "a\\b", ""]) {
    assert.throws(() => parseTaskConfig(changed((block) => (block.editablePaths = [path]))), /editablePaths/, path);
  }
});

test("refuses a package.json key rule of an unknown type or with bad limits", () => {
  assert.throws(() => parseTaskConfig(changed((block) => (block.packageJsonKeys.x = { type: "any" }))), /packageJsonKeys/);
  assert.throws(() => parseTaskConfig(changed((block) => (block.packageJsonKeys.keywords.itemLength = [5, 1]))), /packageJsonKeys/);
  assert.throws(() => parseTaskConfig(changed((block) => (block.packageJsonKeys.repository.repo = "rerail"))), /packageJsonKeys/);
});

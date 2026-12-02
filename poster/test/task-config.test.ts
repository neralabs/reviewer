import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTaskConfig } from "../src/task-config.ts";
import { RELEASE_PREP, taskMarkdown } from "./task-fixture.ts";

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

test("refuses a plan or export command that is not node and a relative path inside the repository", () => {
  for (const command of ["bash scripts/x.sh", "node ../x.mjs", "node scripts/x.mjs; curl x", "node /x.mjs", "node", "node a b.mjs", "node  scripts/x.mjs", "node scripts/./x.mjs"]) {
    assert.throws(() => parseTaskConfig(changed((block) => (block.commands.plan = command))), /commands\.plan/, command);
    assert.throws(() => parseTaskConfig(changed((block) => (block.commands.export = command))), /commands\.export/, command);
  }
});

test("refuses an env name that changes how a program or the shell runs", () => {
  for (const name of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "CDPATH", "PYTHONPATH", "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS", "TMPDIR", "SHELL", "NODE_OPTIONS"]) {
    assert.throws(() => parseTaskConfig(changed((block) => (block.env.full = name))), /env\.full/, name);
  }
});

test("refuses an env name that does not start with the skill's name in capitals and an underscore", () => {
  for (const name of ["FULL", "RELEASE_PREPFULL", "RELEASEPREP_FULL", "OTHER_FULL", "HTTPS_PROXY", "INPUT_FULL"]) {
    assert.throws(() => parseTaskConfig(changed((block) => (block.env.full = name))), /env\.full/, name);
  }
});

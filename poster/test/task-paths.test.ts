import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTaskConfig } from "../src/task-config.ts";
import { editablePath, escapes, packageJsonRefusal, pathRefusal, shown } from "../src/task-paths.ts";
import { RELEASE_PREP, taskMarkdown } from "./task-fixture.ts";

const config = parseTaskConfig(taskMarkdown(RELEASE_PREP));

// The contract's glob table, shared verbatim with rerail's apply.mjs tests (.plan-reviewer-task-workflow.md).
const GLOBS: [string, string, boolean][] = [
  ["package.json", "**/package.json", true],
  ["packs/a/package.json", "**/package.json", true],
  ["docs/a.md", "docs/**/*.md", true],
  ["docs/x/y/a.md", "docs/**/*.md", true],
  ["docs/.hidden/a.md", "docs/**/*.md", false],
  ["packs/a/b/CHANGELOG.md", "packs/*/CHANGELOG.md", false],
  ["docs/rule-syntax/lib/a.md", "docs/rule-syntax/lib/**", true],
];

test("editablePath matches the contract's glob table", () => {
  for (const [path, pattern, match] of GLOBS) assert.equal(editablePath(path, [pattern]), match, `${path} ${pattern}`);
});

test("a negated pattern wins wherever it appears", () => {
  assert.equal(editablePath("docs/rule-syntax/lib/a.md", ["!docs/rule-syntax/lib/**", "docs/**/*.md"]), false);
  assert.equal(editablePath("docs/rule-syntax/lib/a.md", ["docs/**/*.md", "!docs/rule-syntax/lib/**"]), false);
  assert.equal(editablePath("docs/a.md", ["!docs/rule-syntax/lib/**"]), false);
});

test("escapes: a path whose shape says nothing plain of where it lands", () => {
  const escaping = ["/abs", "a/../b", "a//b", "a/./b", "a/", ".git/config", "x/.GIT /y", "docs/.Git./x.md", "a/b~1/c", "docs/RELEAS~1.MD", "a\\b", "a:b", "docs/a.md:stream", "a\u0007b", "a\u0000b", "a\tb", ""];
  for (const path of escaping) assert.equal(escapes(path), true, JSON.stringify(path));
  for (const path of ["CHANGELOG.md", "docs/a/b.md", "packs/php/package.json", ".github/x.md"]) assert.equal(escapes(path), false, path);
});

test("pathRefusal: release prep's paths, as rerail's prepPathRefusal allowed and refused them", () => {
  const allowed = ["CHANGELOG.md", "packs/php/CHANGELOG.md", "README.md", "docs/release.md", "context7.json", "packs/php/README.md", "skills/rerail-create/SKILL.md", "plugins/claude/skills/install/SKILL.md", "package.json", "packs/php/package.json", "docs/a/b.md", "skills/a/b/c.md", "plugins/x/skills/y.md"];
  for (const path of allowed) assert.equal(pathRefusal(path, config), null, path);
  const refused = ["src/cli/cli.ts", ".github/workflows/ci.yml", "skills/x/script.mjs", "test/a.test.ts", "package-lock.json", "packs/php/rules/README.md", "packs/php/x/CHANGELOG.md", "plugins/claude/commands/x.md", "docs/rule-syntax/lib/core.rerail", "docs/rule-syntax/lib/notes.md", "docs/images/x.png", ".changelog/fixed-x.md", ".changeset/config.json", "docs/../src/cli/cli.ts", "skills/../.github/x.md", "/docs/a.md", "docs/./a.md", "docs//a.md", "docs/a\u0000b.md", "docs/a.md/", "docs/.git/x.md", "docs\\a.md", "docs/c:a.md", "docs/GIT~1/x.md"];
  for (const path of refused) assert.match(pathRefusal(path, config) ?? "", /is not a path this task edits/, JSON.stringify(path));
});

test("pathRefusal names the path, shown safely", () => {
  assert.equal(pathRefusal("src/a.ts", config), "`src/a.ts` is not a path this task edits (the task file's editablePaths)");
  assert.equal(shown("a`b<c>\nd"), "a?b?c??d");
  assert.equal(shown("x".repeat(300)).length, 200);
});

const base = JSON.stringify({ name: "p", version: "1.0.0", keywords: ["a"] }, null, 2);
const withKey = (key: string, value: unknown) => JSON.stringify({ name: "p", version: "1.0.0", keywords: ["a"], [key]: value });
const keys = config.packageJsonKeys;
const REPOSITORY = "package.json `repository` may change only to https://github.com/neralabs/rerail, in a form npm reads";
const KEYWORDS = "package.json `keywords` must be a list of at most 20 strings of 1 to 50 characters each";

test("packageJsonRefusal: only the task file's keys may change", () => {
  assert.equal(packageJsonRefusal(base, withKey("repository", "github:neralabs/rerail"), keys), null);
  assert.match(packageJsonRefusal(base, JSON.stringify({ name: "p", version: "1.0.1", keywords: ["a"] }), keys) ?? "", /`version`/);
  assert.match(packageJsonRefusal(base, withKey("scripts", {}), keys) ?? "", /`scripts`/);
  assert.match(packageJsonRefusal(base, JSON.stringify({ version: "1.0.0", keywords: ["a"] }), keys) ?? "", /`name`/);
});

test("packageJsonRefusal: repository only the caller's, in each form npm reads, with a plain directory", () => {
  for (const url of ["git+https://github.com/neralabs/rerail.git", "https://github.com/neralabs/rerail", "github:neralabs/rerail"]) {
    assert.equal(packageJsonRefusal(base, withKey("repository", url), keys), null, url);
    assert.equal(packageJsonRefusal(base, withKey("repository", { type: "git", url }), keys), null, url);
    assert.equal(packageJsonRefusal(base, withKey("repository", { type: "git", url, directory: "packs/php" }), keys), null, url);
  }
  const refused = [
    "https://github.com/someone/rerail",
    "git+https://github.com/neralabs/rerail-fork.git",
    "https://github.com/neralabs/rerail.git/../other",
    "github:neralabs/rerail#main",
    "neralabs/rerail",
    { type: "git", url: "https://example.com/neralabs/rerail" },
    { type: "svn", url: "https://github.com/neralabs/rerail" },
    { url: "https://github.com/neralabs/rerail" },
    { type: "git", url: "https://github.com/neralabs/rerail", directory: "../other" },
    { type: "git", url: "https://github.com/neralabs/rerail", directory: "/packs/php" },
    { type: "git", url: "https://github.com/neralabs/rerail", directory: "packs/./php" },
    { type: "git", url: "https://github.com/neralabs/rerail", directory: "" },
    { type: "git", url: "https://github.com/neralabs/rerail", directory: "packs\\php" },
    { type: "git", url: "https://github.com/neralabs/rerail", bugs: "x" },
    ["https://github.com/neralabs/rerail"],
    null,
    7,
  ];
  for (const value of refused) assert.equal(packageJsonRefusal(base, withKey("repository", value), keys), REPOSITORY, JSON.stringify(value));
  assert.equal(packageJsonRefusal(withKey("repository", "github:neralabs/rerail"), base, keys), REPOSITORY);
});

test("packageJsonRefusal: a reason never shows the new value", () => {
  const reason = packageJsonRefusal(base, withKey("repository", "https://evil.example/x"), keys) ?? "";
  assert.doesNotMatch(reason, /evil/);
});

test("packageJsonRefusal compares own keys only: a __proto__ key added or removed is a change", () => {
  const added = '{"name":"p","version":"1.0.0","keywords":["a"],"__proto__":{}}';
  assert.match(packageJsonRefusal(base, added, keys) ?? "", /`__proto__`/);
  assert.match(packageJsonRefusal(added, base, keys) ?? "", /`__proto__`/);
  assert.equal(packageJsonRefusal(added, added, keys), null);
});

test("packageJsonRefusal leaves a key it did not change alone, whatever it holds", () => {
  const odd = withKey("repository", "https://example.com/elsewhere");
  assert.equal(packageJsonRefusal(odd, odd.replace('["a"]', '["a","b"]'), keys), null);
});

test("packageJsonRefusal: keywords at most 20 strings of 1 to 50 characters", () => {
  assert.equal(packageJsonRefusal(base, withKey("keywords", Array.from({ length: 20 }, (_, index) => `k${index}`)), keys), null);
  assert.equal(packageJsonRefusal(base, withKey("keywords", ["x".repeat(50), "y"]), keys), null);
  assert.equal(packageJsonRefusal(base, withKey("keywords", []), keys), null);
  for (const value of [Array.from({ length: 21 }, (_, index) => `k${index}`), ["x".repeat(51)], [""], ["a", 1], "a", { a: 1 }, null]) {
    assert.equal(packageJsonRefusal(base, withKey("keywords", value), keys), KEYWORDS, JSON.stringify(value));
  }
  assert.equal(packageJsonRefusal(base, JSON.stringify({ name: "p", version: "1.0.0" }), keys), KEYWORDS);
});

test("packageJsonRefusal refuses a package.json that is not a JSON object", () => {
  assert.match(packageJsonRefusal(base, "{not json", keys) ?? "", /not a JSON object/);
  assert.match(packageJsonRefusal(base, "[]", keys) ?? "", /not a JSON object/);
});

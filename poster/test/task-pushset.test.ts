import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTaskConfig } from "../src/task-config.ts";
import { baseOf, leaseRejected, movedHeadAfterLease, pushSetRefusals, readPushSet } from "../src/task-pushset.ts";
import { RELEASE_PREP, taskMarkdown } from "./task-fixture.ts";

const config = parseTaskConfig(taskMarkdown(RELEASE_PREP));
const sha = "a".repeat(40);
const set = (files: unknown[], base = sha) => JSON.stringify({ base, files });

test("readPushSet reads a push set of whole contents and removals", () => {
  assert.deepEqual(readPushSet(set([{ path: "docs/a.md", content: "two\n" }, { path: "docs/b.md", delete: true }])), {
    base: sha,
    files: [{ path: "docs/a.md", content: "two\n" }, { path: "docs/b.md", delete: true }],
  });
});

test("readPushSet refuses a malformed set whole, naming why", () => {
  const malformed: [string, RegExp][] = [
    ["{not json", /JSON/],
    [JSON.stringify({ base: sha }), /files/],
    [JSON.stringify({ base: "main", files: [] }), /base/],
    [JSON.stringify({ base: sha, files: [], extra: 1 }), /extra/],
    [set([{ path: "a.md" }]), /entry 0/],
    [set([{ path: "a.md", content: 7 }]), /entry 0/],
    [set([{ path: "a.md", delete: false }]), /entry 0/],
    [set([{ path: "", content: "x" }]), /entry 0/],
    [set([{ path: "a.md", content: "x", delete: true }]), /entry 0/],
    [set([{ path: "a.md", content: "x" }, { path: "a.md", delete: true }]), /twice/],
    [set(Array.from({ length: 201 }, (_, index) => ({ path: `docs/${index}.md`, content: "x" }))), /200/],
    [set([{ path: "docs/a.md", content: "x".repeat(5 * 1024 * 1024 + 1) }]), /5 MiB/],
  ];
  for (const [text, reason] of malformed) assert.throws(() => readPushSet(text), reason, text.slice(0, 80));
});

// The base commit's tree: blobs with their modes, trees and a submodule (a commit).
const tree: Record<string, { type: string; mode?: string; text?: string }> = {
  docs: { type: "tree" },
  "docs/a.md": { type: "blob", mode: "100644", text: "one\n" },
  "docs/link": { type: "blob", mode: "120000", text: "../src" },
  "docs/link.md": { type: "blob", mode: "120000", text: "a.md" },
  "docs/run.md": { type: "blob", mode: "100755", text: "x" },
  "docs/sub": { type: "commit", mode: "160000" },
  "docs/dir.md": { type: "tree" },
  "CHANGELOG.md": { type: "blob", mode: "100644", text: "# Changelog\n" },
  "package.json": { type: "blob", mode: "100644", text: '{"name":"p","version":"1.0.0","keywords":[]}\n' },
};
const base = { typeAt: (path: string) => tree[path]?.type ?? null, modeAt: (path: string) => tree[path]?.mode ?? null, read: (path: string) => tree[path]?.text ?? null };
const refusals = (files: Parameters<typeof pushSetRefusals>[0]["files"]) => pushSetRefusals({ files, base, config });

test("pushSetRefusals: nothing refused in a set the task may write", () => {
  assert.equal(refusals([{ path: "CHANGELOG.md", content: "# Changelog\n\nThe lead.\n" }, { path: "docs/a.md", delete: true }, { path: "docs/new.md", content: "made\n" }]).size, 0);
});

test("pushSetRefusals: a path the task does not edit, before reading it", () => {
  const unread = { ...base, read: (path: string) => (path.startsWith("src/") ? assert.fail(`read ${path}`) : base.read(path)) };
  const refused = pushSetRefusals({ files: [{ path: "src/x.ts", content: "x" }, { path: "docs/a.md", content: "two" }], base: unread, config });
  assert.deepEqual([...refused], [["src/x.ts", "`src/x.ts` is not a path this task edits (the task file's editablePaths)"]]);
});

test("pushSetRefusals: a package.json changed beyond its keys, new, deleted or unparsable", () => {
  assert.match(refusals([{ path: "package.json", content: '{"name":"p","version":"1.0.1","keywords":[]}' }]).get("package.json") ?? "", /`version`/);
  assert.equal(refusals([{ path: "package.json", content: '{"name":"p","version":"1.0.0","keywords":["x"]}' }]).size, 0);
  assert.match(refusals([{ path: "packs/x/package.json", content: "{}" }]).get("packs/x/package.json") ?? "", /is new/);
  assert.match(refusals([{ path: "package.json", delete: true }]).get("package.json") ?? "", /deleted/);
  assert.match(refusals([{ path: "package.json", content: "}" }]).get("package.json") ?? "", /not a JSON object/);
});

test("pushSetRefusals: a path a directory, a submodule or a file stands in the way of", () => {
  const refused = refusals([{ path: "docs/link/x.md", content: "x" }, { path: "docs/a.md/b.md", content: "x" }, { path: "docs/sub/x.md", content: "x" }]);
  assert.equal(refused.get("docs/link/x.md"), "`docs/link/x.md` is under `docs/link`, which is not a directory in the base commit");
  assert.match(refused.get("docs/a.md/b.md") ?? "", /under `docs\/a.md`/);
  assert.match(refused.get("docs/sub/x.md") ?? "", /under `docs\/sub`/);
  assert.equal(refusals([{ path: "docs/dir.md", content: "x" }]).get("docs/dir.md"), "`docs/dir.md` is a tree in the base commit, not a file");
});

test("pushSetRefusals: both paths when the set writes one as a file and another under it", () => {
  const refused = refusals([{ path: "docs/new.md", content: "file" }, { path: "docs/a.md", content: "two" }, { path: "docs/new.md/b.md", content: "under" }]);
  assert.deepEqual([...refused], [
    ["docs/new.md", "`docs/new.md` is written as a file while the set also writes `docs/new.md/b.md` under it"],
    ["docs/new.md/b.md", "`docs/new.md/b.md` is under `docs/new.md`, which the set also writes as a file"],
  ]);
  // A path refused already, or deleted, is no file among the ones it writes.
  assert.deepEqual([...refusals([{ path: "docs/pkg.md", content: "x" }, { path: "docs/pkg.md/package.json", content: "{}" }]).keys()], ["docs/pkg.md/package.json"]);
  assert.equal(refusals([{ path: "docs/a.md", delete: true }, { path: "docs/a.md/b.md", content: "x" }]).size, 1);
});

test("pushSetRefusals: a path that was not a regular file, and a removal of a path that is not there", () => {
  assert.equal(refusals([{ path: "docs/run.md", content: "y" }]).get("docs/run.md"), "`docs/run.md` had mode 100755: this task edits only regular files (100644)");
  assert.match(refusals([{ path: "docs/link.md", delete: true }]).get("docs/link.md") ?? "", /mode 120000/);
  assert.equal(refusals([{ path: "docs/gone.md", delete: true }]).get("docs/gone.md"), "`docs/gone.md` is not in the base commit, so there is nothing to delete");
});

const commits: Record<string, { author: string; committer: string; parents: string[] }> = {
  release: { author: "neralabs-ci[bot]", committer: "neralabs-ci[bot]", parents: ["main"] },
  prep: { author: "neralabs-reviewer[bot]", committer: "neralabs-reviewer[bot]", parents: ["release"] },
  person: { author: "Someone", committer: "Someone", parents: ["release"] },
  merge: { author: "neralabs-reviewer[bot]", committer: "neralabs-reviewer[bot]", parents: ["release", "person"] },
  onPerson: { author: "neralabs-reviewer[bot]", committer: "neralabs-reviewer[bot]", parents: ["person"] },
  committed: { author: "neralabs-ci[bot]", committer: "Someone", parents: ["main"] },
};
const baseRule = (head: string) => baseOf({ head, commit: (sha: string) => commits[sha] ?? null, baseAuthor: "neralabs-ci[bot]", bot: "neralabs-reviewer[bot]" });

test("baseOf: the base author's commit, or the app's own commit on top of one", () => {
  assert.equal(baseRule("release"), "release");
  assert.equal(baseRule("prep"), "release");
});

test("baseOf: anything else is no base", () => {
  for (const head of ["person", "merge", "onPerson", "committed", "unknown"]) assert.equal(baseRule(head), null, head);
});

test("leaseRejected: the branch moved on the remote, and nothing else", () => {
  assert.ok(leaseRejected(" ! [rejected]        HEAD -> changeset-release/main (stale info)\nerror: failed to push"));
  assert.ok(leaseRejected(" ! [rejected]        HEAD -> changeset-release/main (fetch first)"));
  assert.ok(leaseRejected(" ! [rejected]        HEAD -> changeset-release/main (non-fast-forward)"));
  assert.ok(leaseRejected(" ! [remote rejected] HEAD -> changeset-release/main (cannot lock ref 'refs/heads/changeset-release/main': is at 1 but expected 2)"));
  assert.ok(!leaseRejected(" ! [remote rejected] HEAD -> changeset-release/main (protected branch hook declined)"));
  assert.ok(!leaseRejected("fatal: could not read from remote repository"));
});

test("movedHeadAfterLease: the head the remote names when it is another full sha", () => {
  const [leased, moved] = ["a".repeat(40), "b".repeat(40)];
  const line = (value: string) => `${value}\trefs/heads/changeset-release/main\n`;
  assert.equal(movedHeadAfterLease(line(moved), leased, "changeset-release/main"), moved);
  assert.equal(movedHeadAfterLease(`${"c".repeat(40)}\trefs/heads/other\n${line(moved)}`, leased, "changeset-release/main"), moved);
  assert.equal(movedHeadAfterLease(line(leased), leased, "changeset-release/main"), null);
  assert.equal(movedHeadAfterLease("", leased, "changeset-release/main"), null);
  assert.equal(movedHeadAfterLease(`${"c".repeat(40)}\trefs/heads/changeset-release/main-x\n`, leased, "changeset-release/main"), null);
  for (const value of ["main", "b".repeat(39), "B".repeat(40), `--upload-pack=${moved}`]) assert.equal(movedHeadAfterLease(line(value), leased, "changeset-release/main"), null, value);
});

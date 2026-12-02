import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GitHub } from "../src/github.ts";
import { authEnv, type Git, gitRunner, outcomeNotice, type PushInput, taskPush } from "../src/task-push.ts";
import { commentBody, digest, readMarker } from "../src/task-state.ts";
import { RELEASE_PREP, taskMarkdown } from "./task-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "task-push-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const folder = (name: string) => {
  const path = join(root, `${name}-${(made += 1)}`);
  mkdirSync(path, { recursive: true });
  return path;
};

const BRANCH = "changeset-release/main";
const BOT = "neralabs-reviewer[bot]";
const BASE_AUTHOR = "neralabs-ci[bot]";
const repo = { owner: "neralabs", repo: "rerail" };

/** A git repository that makes the remote's commits by plumbing, as any author. */
function seedRepository() {
  const dir = folder("seed");
  const git = gitRunner(dir);
  const ok = (args: string[], input?: string, env: Record<string, string> = {}) => {
    const result = git(args, { input, env });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  ok(["init", "-q"]);
  const blob = (text: string) => ok(["hash-object", "-w", "--stdin"], text);
  /** A commit of `entries` (path to [mode, text or sha]) on `parents`, by `name`, or `author` and `committer`. */
  const commit = (args: { entries: Record<string, [string, string]>; parents: string[]; author: string; committer?: string; subject: string }) => {
    const index = join(dir, `index-${(made += 1)}`);
    for (const [path, [mode, value]] of Object.entries(args.entries)) {
      ok(["update-index", "--add", "--cacheinfo", `${mode},${mode === "160000" ? value : blob(value)},${path}`], undefined, { GIT_INDEX_FILE: index });
    }
    const tree = ok(["write-tree"], undefined, { GIT_INDEX_FILE: index });
    const committer = args.committer ?? args.author;
    const who = { GIT_AUTHOR_NAME: args.author, GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: committer, GIT_COMMITTER_EMAIL: "c@example.com" };
    return ok(["commit-tree", "--no-gpg-sign", tree, ...args.parents.flatMap((parent) => ["-p", parent]), "-m", args.subject], undefined, who);
  };
  return { dir, ok, commit };
}

const BASE_FILES: Record<string, [string, string]> = {
  "CHANGELOG.md": ["100644", "# Changelog\n"],
  "docs/a.md": ["100644", "one\n"],
  "docs/run.md": ["100755", "#!/bin/sh\n"],
  "docs/link.md": ["120000", "a.md"],
  "docs/sub": ["160000", "c".repeat(40)],
  "package.json": ["100644", '{"name":"p","version":"1.0.0","keywords":[]}\n'],
};

/**
 * A remote whose target branch holds `main`, then the base author's Release commit, then, for `top`, the app's own
 * commit (`prep`, with `prepFiles` over the base) or a person's (`person`).
 */
function remoteWith(top: "base" | "prep" | "person" = "base", prepFiles: Record<string, [string, string]> = { "CHANGELOG.md": ["100644", "# Changelog\n\nOld lead.\n"] }) {
  const seed = seedRepository();
  const main = seed.commit({ entries: { "CHANGELOG.md": ["100644", "# Changelog\n"] }, parents: [], author: "Someone", subject: "main" });
  const base = seed.commit({ entries: BASE_FILES, parents: [main], author: BASE_AUTHOR, subject: "Release" });
  const tops = {
    base: () => base,
    prep: () => seed.commit({ entries: { ...BASE_FILES, ...prepFiles }, parents: [base], author: BOT, subject: "Release prep through 0000000000" }),
    person: () => seed.commit({ entries: { ...BASE_FILES, "docs/a.md": ["100644", "mine\n"] }, parents: [base], author: "Someone", subject: "Fix" }),
  };
  const head = tops[top]();
  const remote = folder("remote.git");
  seed.ok(["init", "-q", "--bare", remote]);
  seed.ok(["push", "-q", remote, `${main}:refs/heads/main`, `${head}:refs/heads/${BRANCH}`]);
  const remoteOk = (args: string[]) => {
    const result = gitRunner(remote)(args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  return { seed, remote, main, base, head, tip: () => remoteOk(["rev-parse", `refs/heads/${BRANCH}`]), show: (format: string, rev: string) => remoteOk(["show", "-s", `--format=${format}`, rev]), cat: (rev: string, path: string) => remoteOk(["show", `${rev}:${path}`]) };
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** A GitHub client answering as GitHub does for one open Release pull request and its comments; writes are recorded. */
function fakeGitHub(args: { pull?: number | null; comments?: { id: number; login: string; body: string }[] }) {
  const calls: Call[] = [];
  const gh = new GitHub("token");
  const pull = args.pull === undefined ? 1099 : args.pull;
  gh.request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body });
    if (method !== "GET") return { id: 1 } as T;
    if (path === "/repos/neralabs/rerail") return { default_branch: "main" } as T;
    if (path === `/repos/neralabs/rerail/pulls?state=open&head=${encodeURIComponent(`neralabs:${BRANCH}`)}`) return (pull === null ? [] : [{ number: pull }]) as T;
    if (path === "/users/neralabs-reviewer%5Bbot%5D") return { id: 123, login: BOT } as T;
    throw new Error(`unexpected GET ${path}`);
  };
  gh.text = async (path: string) => {
    calls.push({ method: "GET", path, body: undefined });
    assert.equal(path, "/repos/neralabs/rerail/contents/.github/release-prep.md?ref=main");
    return taskMarkdown(RELEASE_PREP);
  };
  gh.paginate = async <T>(path: string): Promise<T[]> => {
    calls.push({ method: "GET", path, body: undefined });
    assert.equal(path, "/repos/neralabs/rerail/issues/1099/comments");
    return (args.comments ?? []).map(({ id, login, body }) => ({ id, user: { login }, body })) as T[];
  };
  const writes = () => calls.filter((call) => call.method !== "GET");
  return { gh, calls, writes };
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const STATE = { through: SHA, stable: "0.2.3", pr: "1099" };
const previousComment = (run = "400", extra: Partial<Parameters<typeof commentBody>[0]> = {}) => ({
  id: 77,
  login: BOT,
  body: commentBody({ marker: "release-prep", status: "Earlier.", notes: [], push: [], state: { through: "f".repeat(40), stable: "0.2.2", pr: "1099" }, digest: "d".repeat(64), runId: run, ...extra }),
});

/** The agent job's artifact: push.json on `base`, kept.json and status.md. */
function agentFolder(base: string, files: unknown[], kept: unknown = [{ path: "CHANGELOG.md", old: "a", new: "b" }], status = "Checked 2 pull requests.\n") {
  const dir = folder("agent");
  writeFileSync(join(dir, "push.json"), typeof files === "string" ? files : JSON.stringify({ base, files }));
  writeFileSync(join(dir, "kept.json"), JSON.stringify(kept));
  writeFileSync(join(dir, "status.md"), status);
  return dir;
}

/** Runs taskPush against `scene`'s remote, recording every git call; `push` stands in for `git push` when given. */
async function run(args: { scene: ReturnType<typeof remoteWith>; github: ReturnType<typeof fakeGitHub>; input: Partial<PushInput>; push?: (real: Git, gitArgs: string[]) => ReturnType<Git> }) {
  const clone = folder("clone");
  const real = gitRunner(clone);
  const gitCalls: string[][] = [];
  const git: Git = (gitArgs, options) => {
    gitCalls.push(gitArgs);
    return args.push !== undefined && gitArgs.includes("push") ? args.push(real, gitArgs) : real(gitArgs, options);
  };
  const keptDir = join(folder("kept"), "task-kept");
  const input: PushInput = {
    taskFile: ".github/release-prep.md",
    run: "model",
    note: "",
    state: JSON.stringify(STATE),
    result: JSON.stringify({ state: {}, notes: [] }),
    pull: "1099",
    head: args.scene.head,
    agentDir: agentFolder(args.scene.base, []),
    keptDir,
    runId: "500",
    ...args.input,
  };
  const deps = { read: args.github.gh, write: args.github.gh, repo, botLogin: BOT, git, remote: args.scene.remote, scratch: folder("scratch") };
  const outcome = await taskPush(deps, input);
  return { outcome, clone, gitCalls, keptDir, kept: existsSync(keptDir) ? readdirSync(keptDir).sort() : null };
}

const commentOf = (github: ReturnType<typeof fakeGitHub>) => {
  const writes = github.writes();
  assert.equal(writes.length, 1, JSON.stringify(writes));
  return { ...writes[0]!, text: (writes[0]!.body as { body: string }).body };
};

test("push: applies the set to the base as the app's commit, writes the comment, and keeps the set", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const files = [{ path: "CHANGELOG.md", content: "# Changelog\n\nThe lead.\n" }, { path: "docs/a.md", delete: true }, { path: "docs/new.md", content: "made\n" }];
  const agentDir = agentFolder(scene.base, files);
  const result = await run({ scene, github, input: { agentDir } });
  assert.equal(result.outcome, "pushed");
  const tip = scene.tip();
  assert.equal(scene.show("%P", tip), scene.base);
  assert.equal(scene.show("%an|%ae|%cn|%ce", tip), `${BOT}|123+${BOT}@users.noreply.github.com|${BOT}|123+${BOT}@users.noreply.github.com`);
  assert.equal(scene.show("%s", tip), "Release prep through 0123456789");
  assert.equal(scene.cat(tip, "CHANGELOG.md"), "# Changelog\n\nThe lead.");
  assert.equal(scene.cat(tip, "docs/new.md"), "made");
  assert.equal(gitRunner(scene.remote)(["cat-file", "-e", `${tip}:docs/a.md`]).status, 128);
  const comment = commentOf(github);
  assert.equal(comment.method, "POST");
  assert.equal(comment.path, "/repos/neralabs/rerail/issues/1099/comments");
  assert.equal(comment.text.split("\n")[0], "<!-- release-prep -->");
  assert.match(comment.text, /Checked 2 pull requests\./);
  assert.doesNotMatch(comment.text, /### Push/);
  assert.equal(readMarker(comment.text, "release-prep", "through"), SHA);
  assert.equal(readMarker(comment.text, "release-prep", "run"), "500");
  assert.match(readMarker(comment.text, "release-prep", "digest") ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(result.kept, ["edits.json", "status.md"]);
  assert.equal(readFileSync(join(result.keptDir, "edits.json"), "utf8"), readFileSync(join(agentDir, "kept.json"), "utf8"));
  assert.equal(readFileSync(join(result.keptDir, "status.md"), "utf8"), "Checked 2 pull requests.\n");
});

test("push: the digest is the kept set's and the status's, and result.json's state and notes win", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const kept = [{ path: "CHANGELOG.md", old: "a", new: "b" }, { lead: "0.2.4 makes x.", was: "0.2.3 lead." }];
  const agentDir = agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }], kept, "Checked 2 pull requests.\n");
  await run({ scene, github, input: { agentDir, result: JSON.stringify({ state: { stable: "0.2.4" }, notes: ["- Some pull requests were not fully checked."] }) } });
  const { text } = commentOf(github);
  assert.equal(readMarker(text, "release-prep", "digest"), "4d4b51d87dbdfceb800d104b9b53f9ecb5189de6d8f1dede61a49a7337268758");
  assert.equal(readMarker(text, "release-prep", "stable"), "0.2.4");
  assert.equal(readMarker(text, "release-prep", "through"), SHA);
  assert.match(text, /- Some pull requests were not fully checked\./);
});

test("replaces its own previous commit: the new commit's parent is the base, pushed with a lease on the head", async () => {
  const scene = remoteWith("prep");
  const github = fakeGitHub({ comments: [previousComment()] });
  const agentDir = agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "# Changelog\n\nNew lead.\n" }]);
  const result = await run({ scene, github, input: { agentDir } });
  assert.equal(result.outcome, "pushed");
  assert.equal(scene.show("%P", scene.tip()), scene.base);
  const push = result.gitCalls.find((call) => call.includes("push"));
  assert.ok(push?.includes(`--force-with-lease=refs/heads/${BRANCH}:${scene.head}`), JSON.stringify(push));
  const comment = commentOf(github);
  assert.equal(comment.method, "PATCH");
  assert.equal(comment.path, "/repos/neralabs/rerail/issues/comments/77");
});

test("skips an identical tree: unchanged, the comment is still written, and the set is kept", async () => {
  const scene = remoteWith("prep", { "CHANGELOG.md": ["100644", "# Changelog\n\nSame.\n"] });
  const github = fakeGitHub({});
  const result = await run({ scene, github, input: { agentDir: agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "# Changelog\n\nSame.\n" }]) } });
  assert.equal(result.outcome, "unchanged");
  assert.equal(scene.tip(), scene.head);
  assert.ok(!result.gitCalls.some((call) => call.includes("push")));
  commentOf(github);
  assert.deepEqual(result.kept, ["edits.json", "status.md"]);
});

test("an empty set on a bare base commit still puts the app's commit on it, with the base's tree", async () => {
  const scene = remoteWith("base");
  const result = await run({ scene, github: fakeGitHub({}), input: {} });
  assert.equal(result.outcome, "pushed");
  assert.notEqual(scene.tip(), scene.base);
  assert.equal(scene.show("%P", scene.tip()), scene.base);
  assert.equal(scene.show("%T", scene.tip()), scene.show("%T", scene.base));
  assert.equal(scene.show("%an|%cn", scene.tip()), `${BOT}|${BOT}`);
});

test("an empty set on the app's commit with the base's tree is unchanged: the app's commit stays", async () => {
  const scene = remoteWith("prep", {});
  const result = await run({ scene, github: fakeGitHub({}), input: {} });
  assert.equal(result.outcome, "unchanged");
  assert.equal(scene.tip(), scene.head);
});

test("an empty set on the app's commit with edits puts a fresh app commit on the base, never the bare base", async () => {
  const scene = remoteWith("prep");
  const result = await run({ scene, github: fakeGitHub({}), input: {} });
  assert.equal(result.outcome, "pushed");
  assert.notEqual(scene.tip(), scene.base);
  assert.equal(scene.show("%P", scene.tip()), scene.base);
  assert.equal(scene.show("%T", scene.tip()), scene.show("%T", scene.base));
});

test("refuses a head by someone else (base rule): the comment says so, nothing is pushed or kept", async () => {
  const scene = remoteWith("person");
  const github = fakeGitHub({ comments: [previousComment()] });
  const result = await run({ scene, github, input: { agentDir: agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }]) } });
  assert.equal(result.outcome, "foreign");
  assert.equal(scene.tip(), scene.head);
  assert.equal(result.kept, null);
  const { text } = commentOf(github);
  assert.match(text, /someone else/);
  assert.match(text, /^Earlier\.$/m);
  // The previous run's state and digest stay, so the next run starts from where that one left off.
  assert.equal(readMarker(text, "release-prep", "through"), "f".repeat(40));
  assert.equal(readMarker(text, "release-prep", "digest"), "d".repeat(64));
  assert.equal(readMarker(text, "release-prep", "run"), "500");
});

test("refuses an older run: a newer run wrote the comment, so nothing is written or kept", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({ comments: [previousComment("501")] });
  const result = await run({ scene, github, input: { agentDir: agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }]) } });
  assert.equal(result.outcome, "older-run");
  assert.deepEqual(github.writes(), []);
  assert.equal(result.kept, null);
  assert.equal(scene.tip(), scene.base);
});

test("the newest comment by the app with the header counts; a person's or one without the header does not", async () => {
  const scene = remoteWith("base");
  const forged = { ...previousComment("900"), id: 5, login: "someone" };
  const unheaded = { id: 6, login: BOT, body: `Hi\n${previousComment("900").body}` };
  const github = fakeGitHub({ comments: [previousComment("300"), forged, unheaded, { ...previousComment("400"), id: 78 }] });
  const result = await run({ scene, github, input: {} });
  assert.equal(result.outcome, "pushed");
  assert.equal(commentOf(github).path, "/repos/neralabs/rerail/issues/comments/78");
});

test("a different pull request is open, or none: nothing is written or kept", async () => {
  for (const pull of [2000, null]) {
    const scene = remoteWith("base");
    const github = fakeGitHub({ pull });
    const result = await run({ scene, github, input: {} });
    assert.equal(result.outcome, "other-pull", String(pull));
    assert.deepEqual(github.writes(), []);
    assert.equal(result.kept, null);
  }
});

test("moved: keeps kept.json as is and writes the agent's state, with a moved note", async () => {
  const scene = remoteWith("prep");
  const github = fakeGitHub({});
  const agentDir = agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }]);
  const result = await run({ scene, github, input: { agentDir, head: scene.base } });
  assert.equal(result.outcome, "moved");
  assert.equal(scene.tip(), scene.head);
  assert.ok(!result.gitCalls.some((call) => call.includes("push")));
  assert.equal(readFileSync(join(result.keptDir, "edits.json"), "utf8"), readFileSync(join(agentDir, "kept.json"), "utf8"));
  const { text } = commentOf(github);
  assert.match(text, /### Push\n\n- The branch moved/);
  assert.equal(readMarker(text, "release-prep", "through"), SHA);
});

test("a push set resolved on another base counts as moved", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const result = await run({ scene, github, input: { agentDir: agentFolder(scene.main, [{ path: "CHANGELOG.md", content: "x\n" }]) } });
  assert.equal(result.outcome, "moved");
  assert.equal(scene.tip(), scene.base);
  assert.deepEqual(result.kept, ["edits.json", "status.md"]);
});

test("a run whose branch moved under it: the lease fails and the remote shows the new head, so it is moved", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const other = scene.seed.commit({ entries: BASE_FILES, parents: [scene.base], author: "Someone", subject: "Meanwhile" });
  const result = await run({
    scene,
    github,
    input: { agentDir: agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }]) },
    push: (real, gitArgs) => {
      scene.seed.ok(["push", "-q", "-f", scene.remote, `${other}:refs/heads/${BRANCH}`]);
      return real(gitArgs);
    },
  });
  assert.equal(result.outcome, "moved");
  assert.equal(scene.tip(), other);
  assert.deepEqual(result.kept, ["edits.json", "status.md"]);
  assert.match(commentOf(github).text, /The branch moved/);
});

test("lease fails, remote shows no move: nothing, with no comment and nothing kept", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const result = await run({
    scene,
    github,
    input: { agentDir: agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }]) },
    push: () => ({ status: 1, stdout: "", stderr: ` ! [rejected]        HEAD -> ${BRANCH} (stale info)\nerror: failed to push some refs\n` }),
  });
  assert.equal(result.outcome, "nothing");
  assert.deepEqual(github.writes(), []);
  assert.equal(result.kept, null);
});

test("a push that fails for another reason throws, having written nothing", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  await assert.rejects(
    run({ scene, github, input: { agentDir: agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }]) }, push: () => ({ status: 1, stdout: "", stderr: " ! [remote rejected] HEAD -> x (protected branch hook declined)\n" }) }),
    /protected branch hook declined/,
  );
  assert.deepEqual(github.writes(), []);
});

test("run none with a note: comment-only, with the note, the plan's state and the previous digest", async () => {
  const scene = remoteWith("prep");
  const github = fakeGitHub({ comments: [previousComment()] });
  const result = await run({ scene, github, input: { run: "none", note: "A full pass is due.", result: "" } });
  assert.equal(result.outcome, "comment-only");
  assert.equal(result.kept, null);
  assert.ok(!result.gitCalls.some((call) => call.includes("push")));
  const { text } = commentOf(github);
  assert.match(text, /A full pass is due\./);
  assert.equal(readMarker(text, "release-prep", "through"), SHA);
  assert.equal(readMarker(text, "release-prep", "digest"), "d".repeat(64));
});

test("run none without a note writes nothing", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({ comments: [previousComment()] });
  const result = await run({ scene, github, input: { run: "none", note: "", result: "" } });
  assert.equal(result.outcome, "nothing");
  assert.deepEqual(github.writes(), []);
});

test("refuses a symlink, an executable, a submodule and a path the task does not edit, listed under Push; the rest is pushed", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const files = [
    { path: "docs/link.md", content: "x\n" },
    { path: "docs/run.md", content: "x\n" },
    { path: "docs/sub/x.md", content: "x\n" },
    { path: "src/x.ts", content: "x\n" },
    { path: "package.json", content: '{"name":"p","version":"9.9.9","keywords":[]}' },
    { path: "CHANGELOG.md", content: "kept\n" },
  ];
  const result = await run({ scene, github, input: { agentDir: agentFolder(scene.base, files) } });
  assert.equal(result.outcome, "pushed");
  const tip = scene.tip();
  assert.equal(scene.cat(tip, "CHANGELOG.md"), "kept");
  assert.equal(scene.cat(tip, "docs/run.md"), "#!/bin/sh");
  const { text } = commentOf(github);
  for (const path of ["docs/link.md", "docs/run.md", "docs/sub/x.md", "src/x.ts"]) assert.match(text, new RegExp(`### Push[\\s\\S]*- \`${path.replaceAll(".", "\\.")}\``), path);
  assert.match(text, /package\.json `version` is not a key this task edits/);
});

test("writes blobs, never the work tree: the clone holds nothing but its git folder", async () => {
  const scene = remoteWith("base");
  const result = await run({ scene, github: fakeGitHub({}), input: { agentDir: agentFolder(scene.base, [{ path: "docs/new.md", content: "made\n" }]) } });
  assert.equal(result.outcome, "pushed");
  assert.deepEqual(readdirSync(result.clone), [".git"]);
});

test("refuses an oversized or malformed push set: nothing is pushed or kept, and the comment says why", async () => {
  const cases: [unknown[], RegExp][] = [
    [Array.from({ length: 201 }, (_, index) => ({ path: `docs/${index}.md`, content: "x" })), /201 files, more than the 200/],
    [[{ path: "docs/a.md", content: "x".repeat(5 * 1024 * 1024 + 1) }], /over 5 MiB/],
    [[{ path: "docs/a.md" }], /entry 0/],
  ];
  for (const [files, reason] of cases) {
    const scene = remoteWith("prep");
    const github = fakeGitHub({ comments: [previousComment()] });
    const result = await run({ scene, github, input: { agentDir: agentFolder(scene.base, files) } });
    assert.equal(result.outcome, "comment-only");
    assert.equal(scene.tip(), scene.head);
    assert.equal(result.kept, null);
    const { text } = commentOf(github);
    assert.match(text, /### Push/);
    assert.match(text, reason);
    assert.equal(readMarker(text, "release-prep", "digest"), "d".repeat(64));
  }
});

test("a state value the contract refuses stops the job before it writes anything", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const keptDir = join(folder("kept"), "task-kept");
  await assert.rejects(run({ scene, github, input: { keptDir, agentDir: agentFolder(scene.base, [{ path: "CHANGELOG.md", content: "x\n" }]), result: JSON.stringify({ state: { through: "x --> <img>" }, notes: [] }) } }), /through/);
  assert.deepEqual(github.writes(), []);
  assert.equal(scene.tip(), scene.base);
  assert.ok(!existsSync(keptDir));
});

test("gitRunner runs no hook and reads no user config", () => {
  const dir = folder("hooked");
  const hooks = folder("hooks");
  const marker = join(root, `hook-ran-${made}`);
  writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const scene = remoteWith("base");
  const git = gitRunner(dir);
  assert.equal(git(["init", "-q"]).status, 0);
  assert.equal(git(["config", "core.hooksPath", hooks]).status, 0);
  assert.equal(git(["fetch", "-q", scene.remote, `refs/heads/${BRANCH}`]).status, 0);
  const pushed = git(["push", "-q", scene.remote, `FETCH_HEAD:refs/heads/copy`]);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.ok(!existsSync(marker));
  assert.equal(git(["config", "--global", "--get", "user.name"]).stdout, "");
});

test("authEnv carries the token as an http header in the environment, never in git's arguments", () => {
  const env = authEnv("https://github.com", "ghs_secret");
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from("x-access-token:ghs_secret").toString("base64")}`);
});

test("a long status is cut in the comment but kept whole, as the digest reads it", async () => {
  const scene = remoteWith("base");
  const github = fakeGitHub({});
  const status = `${"x".repeat(70_000)}\n`;
  const kept: unknown[] = [];
  const result = await run({ scene, github, input: { agentDir: agentFolder(scene.base, [{ path: "docs/new.md", content: "made\n" }], kept, status) } });
  assert.equal(result.outcome, "pushed");
  assert.equal(readFileSync(join(result.keptDir, "status.md"), "utf8"), status);
  const { text } = commentOf(github);
  assert.ok(text.length < 61_000);
  assert.match(text, /The status was cut to fit the comment\./);
  assert.equal(readMarker(text, "release-prep", "digest"), digest(kept, status));
});

test("an outcome that writes nothing leaves a notice saying why; the others leave none", () => {
  assert.match(outcomeNotice("other-pull") ?? "", /^::notice::.*another pull request/i);
  assert.match(outcomeNotice("older-run") ?? "", /^::notice::.*newer run/i);
  for (const outcome of ["pushed", "unchanged", "moved", "foreign", "comment-only", "nothing"] as const) assert.equal(outcomeNotice(outcome), null, outcome);
});

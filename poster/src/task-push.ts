// The task workflow's push job (docs/task.md, "The push job"): the one place the task workflow writes. It reads the
// task file from the default branch and the open pull request for its target branch itself, applies the agent job's
// push set to the base commit in a temporary index from blobs it writes, commits as the app's bot, pushes with a lease
// on the head it read, keeps the kept set for the next run, and upserts the task comment. What it decides comes from
// task-pushset.ts and task-state.ts; this module runs git and calls GitHub.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileAt, GitHub, type RepoRef } from "./github.ts";
import { parseTaskConfig, type TaskConfig } from "./task-config.ts";
import { type BaseTree, baseOf, type CommitInfo, leaseRejected, movedHeadAfterLease, type PushSet, pushSetRefusals, readPushSet } from "./task-pushset.ts";
import { commentBody, commitSubject, digest, isTaskComment, mergedState, readMarker, shownText } from "./task-state.ts";
import { appendSummary, requireEnv, type Settings, setOutputs } from "./settings.ts";

export type PushOutcome = "pushed" | "unchanged" | "moved" | "foreign" | "other-pull" | "older-run" | "comment-only" | "nothing";

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Runs git with `args` in one folder; `input` is its stdin, `env` adds to its environment. */
export type Git = (args: string[], options?: { input?: string; env?: Record<string, string> }) => GitResult;

/**
 * git run in `cwd` with neither the user's nor the system's config, no hooks, no fsmonitor, no prompt, and paths
 * taken literally; `env` (the auth header, say) is added to every call.
 */
export function gitRunner(cwd: string, env: Record<string, string> = {}): Git {
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, ...inherited } = process.env;
  const base = { ...inherited, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", ...env };
  return (args, options = {}) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      input: options.input,
      env: { ...base, ...options.env },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
}

/** The environment that gives git the token as an http header for `server`, so it never appears in an argument list. */
export function authEnv(server: string, token: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${server.replace(/\/$/, "")}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

export interface PushDeps {
  /** The job's read-only GITHUB_TOKEN. */
  read: GitHub;
  /** The app's token: the comment is written with it. */
  write: GitHub;
  repo: RepoRef;
  botLogin: string;
  /** git in an empty folder the clone is made in; it carries the token for `remote`. */
  git: Git;
  remote: string;
  /** A folder for the temporary index, outside the clone. */
  scratch: string;
}

export interface PushInput {
  /** The task file's path in the caller repository; read again at the default branch. */
  taskFile: string;
  /** The agent job's outputs: the plan's run, note and state, result.json, the pull request and head it read. */
  run: string;
  note: string;
  state: string;
  result: string;
  pull: string;
  head: string;
  /** The task-agent artifact's folder: push.json, kept.json, status.md. */
  agentDir: string;
  /** The task-kept folder this run writes edits.json and status.md to. */
  keptDir: string;
  runId: string;
}

const MOVED = "The branch moved during this run, so nothing was pushed; the next run applies the kept edits again.";
const FOREIGN = "A commit by someone else is on top of the base commit, so nothing was pushed or kept; the next run tries again.";

/** The workflow notice for an outcome that writes nothing at all, not even the comment, or null for the others. */
export function outcomeNotice(outcome: PushOutcome): string | null {
  if (outcome === "other-pull") return "::notice::Another pull request, or none, is open for the target branch than the one the agent job planned on, so nothing was pushed, kept or commented.";
  if (outcome === "older-run") return "::notice::A newer run already wrote the task comment, so this run pushed, kept and commented nothing.";
  return null;
}

interface Comment {
  id: number;
  user: { login: string } | null;
  body: string | null;
}

/** The run's own files and values, read and checked before anything is written. */
interface AgentRun {
  state: Record<string, string>;
  notes: string[];
  status: string;
  kept: string;
  digest: string;
  set: PushSet | Error;
  subject: string;
}

function parsedJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${what} is not JSON: ${(error as Error).message}`);
  }
}

function readAgentRun(input: PushInput, config: TaskConfig, planState: Record<string, string>): AgentRun {
  const result = parsedJson(input.result, "result.json") as { state?: unknown; notes?: unknown } | null;
  if (result === null || typeof result !== "object" || Array.isArray(result)) throw new Error("result.json must be an object");
  const notes = result.notes ?? [];
  if (!Array.isArray(notes) || !notes.every((note) => typeof note === "string")) throw new Error("result.json: notes must be a list of strings");
  const state = mergedState(planState, (result.state ?? {}) as Record<string, string>, config);
  const kept = readFileSync(join(input.agentDir, "kept.json"), "utf8");
  const keptValue = parsedJson(kept, "kept.json");
  if (!Array.isArray(keptValue)) throw new Error("kept.json must be a JSON array");
  const status = readFileSync(join(input.agentDir, "status.md"), "utf8");
  let set: PushSet | Error;
  try {
    set = readPushSet(readFileSync(join(input.agentDir, "push.json"), "utf8"));
  } catch (error) {
    set = error as Error;
  }
  return { state, notes, status, kept, digest: digest(keptValue, status), set, subject: commitSubject(config.commit.subject, state) };
}

/** The git calls the push makes in its clone. */
function gitOps(git: Git, scratch: string) {
  const ok = (args: string[], options?: Parameters<Git>[1]) => {
    const result = git(args, options);
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    return result.stdout;
  };
  const commit = (sha: string): CommitInfo | null => {
    const result = git(["show", "-s", "--format=%an%x00%cn%x00%P", sha]);
    if (result.status !== 0) return null;
    const [author = "", committer = "", parents = ""] = result.stdout.trimEnd().split("\0");
    return { author, committer, parents: parents.split(" ").filter((parent) => parent !== "") };
  };
  /** The base commit's tree, read through ls-tree and cat-file, each answer kept. */
  const tree = (base: string): BaseTree => {
    const entries = new Map<string, { mode: string; type: string } | null>();
    const entry = (path: string) => {
      if (!entries.has(path)) {
        const [line = ""] = ok(["ls-tree", "-z", base, "--", path]).split("\0");
        const [meta = "", name] = line.split("\t");
        const [mode = "", type = ""] = meta.split(" ");
        entries.set(path, name === path ? { mode, type } : null);
      }
      return entries.get(path) ?? null;
    };
    return {
      typeAt: (path) => entry(path)?.type ?? null,
      modeAt: (path) => entry(path)?.mode ?? null,
      read: (path) => (entry(path)?.type === "blob" ? ok(["cat-file", "blob", `${base}:${path}`]) : null),
    };
  };
  /** The tree of `base` with `set`'s files written and removed, less `refused`, made in a temporary index. */
  const writeTree = (base: string, set: PushSet, refused: Map<string, string>) => {
    const env = { GIT_INDEX_FILE: join(mkdtempSync(join(scratch, "index-")), "index") };
    ok(["read-tree", base], { env });
    for (const file of set.files) {
      if (refused.has(file.path)) continue;
      if ("delete" in file) ok(["update-index", "--force-remove", "--", file.path], { env });
      else ok(["update-index", "--add", "--cacheinfo", `100644,${ok(["hash-object", "-w", "--stdin"], { input: file.content }).trim()},${file.path}`], { env });
    }
    return ok(["write-tree"], { env }).trim();
  };
  return { ok, commit, tree, writeTree };
}

/**
 * The push job. Reads the task file at the default branch and the open pull request for its target branch; stops,
 * writing nothing, when that is not the pull request the agent job read or a newer run wrote the comment. Then, by
 * the plan's `run`: `none` writes only the note as the comment; otherwise the push set is applied to the base commit
 * the base rule finds and pushed with a lease on the head, unless the head is someone else's (`foreign`) or moved
 * (`moved`: kept, not pushed). Every value is checked before anything is written; the kept set is written before the
 * comment, so a failed comment still keeps it, and nothing else is written before the lease succeeds.
 */
export async function taskPush(deps: PushDeps, input: PushInput): Promise<PushOutcome> {
  const { owner, repo: name } = deps.repo;
  const repository = await deps.read.get<{ default_branch: string }>(`/repos/${owner}/${name}`);
  const markdown = await fileAt(deps.read, deps.repo, input.taskFile, repository.default_branch);
  if (markdown === undefined) throw new Error(`${input.taskFile} is not on ${repository.default_branch}`);
  const config = parseTaskConfig(markdown);
  const { marker } = config.comment;
  const planState = mergedState(parsedJson(input.state, "the plan's state") as Record<string, string>, {}, config);
  if (input.run === "none" && input.note === "") return "nothing";
  const agent = input.run === "none" ? null : readAgentRun(input, config, planState);

  const branch = config.target.branch;
  const pulls = await deps.read.get<{ number: number }[]>(`/repos/${owner}/${name}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  if (pulls.length !== 1 || String(pulls[0]?.number) !== input.pull) return "other-pull";
  const comments = await deps.read.paginate<Comment>(`/repos/${owner}/${name}/issues/${input.pull}/comments`);
  const previous = comments.filter((comment) => comment.user?.login === deps.botLogin && isTaskComment(comment.body ?? "", marker)).at(-1) ?? null;
  const previousBody = previous?.body ?? "";
  if (Number(readMarker(previousBody, marker, "run") ?? 0) > Number(input.runId)) return "older-run";

  const upsert = (body: string) =>
    previous === null
      ? deps.write.request("POST", `/repos/${owner}/${name}/issues/${input.pull}/comments`, { body })
      : deps.write.request("PATCH", `/repos/${owner}/${name}/issues/comments/${previous.id}`, { body });
  const previousState = Object.fromEntries(config.comment.state.map((key) => [key, readMarker(previousBody, marker, key) ?? ""]));
  const previousDigest = readMarker(previousBody, marker, "digest");
  const body = (args: { status: string; notes: string[]; push: string[]; state: Record<string, string>; digest: string | null }) => commentBody({ marker, runId: input.runId, ...args });

  if (agent === null) {
    await upsert(body({ status: input.note, notes: [], push: [], state: planState, digest: previousDigest }));
    return "comment-only";
  }
  if (agent.set instanceof Error) {
    await upsert(body({ status: agent.status, notes: agent.notes, push: [`The push set was malformed, so nothing was pushed or kept: ${agent.set.message}`], state: previousState, digest: previousDigest }));
    return "comment-only";
  }

  const keep = () => {
    mkdirSync(input.keptDir, { recursive: true });
    writeFileSync(join(input.keptDir, "edits.json"), agent.kept);
    writeFileSync(join(input.keptDir, "status.md"), agent.status);
  };
  const finish = async (outcome: PushOutcome, push: string[]) => {
    keep();
    await upsert(body({ status: agent.status, notes: agent.notes, push, state: agent.state, digest: agent.digest }));
    return outcome;
  };

  const git = gitOps(deps.git, deps.scratch);
  git.ok(["init", "-q"]);
  git.ok(["fetch", "-q", "--no-tags", "--depth=3", deps.remote, `+refs/heads/${branch}:refs/remotes/origin/target`]);
  const head = git.ok(["rev-parse", "refs/remotes/origin/target"]).trim();
  const base = baseOf({ head, commit: git.commit, baseAuthor: config.target.baseAuthor, bot: deps.botLogin });
  if (base === null) {
    await upsert(body({ status: shownText(previousBody, marker), notes: [], push: [FOREIGN], state: previousState, digest: previousDigest }));
    return "foreign";
  }
  if (head !== input.head || agent.set.base !== base) return finish("moved", [MOVED]);

  const refused = pushSetRefusals({ files: agent.set.files, base: git.tree(base), config });
  const lines = [...refused.values()];
  const tree = git.writeTree(base, agent.set, refused);
  // The base rule put the head on this base: a head other than the base is the app's commit on it, so one with this
  // tree is the same tree on the same base. The app's commit goes on the base even with the base's own tree, an
  // empty set: it records that the task ran on that base, and a bare base never counts as unchanged.
  if (head !== base && tree === git.ok(["rev-parse", `${head}^{tree}`]).trim()) return finish("unchanged", lines);
  const user = await deps.read.get<{ id: number }>(`/users/${encodeURIComponent(deps.botLogin)}`);
  const email = `${user.id}+${deps.botLogin}@users.noreply.github.com`;
  const who = { GIT_AUTHOR_NAME: deps.botLogin, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: deps.botLogin, GIT_COMMITTER_EMAIL: email };
  const target = git.ok(["commit-tree", "--no-gpg-sign", tree, "-p", base, "-m", agent.subject], { env: who }).trim();

  const pushed = deps.git(["push", `--force-with-lease=refs/heads/${branch}:${head}`, deps.remote, `${target}:refs/heads/${branch}`]);
  if (pushed.status !== 0) {
    const output = `${pushed.stdout}\n${pushed.stderr}`;
    if (!leaseRejected(output)) throw new Error(`git push failed: ${output.trim()}`);
    const moved = movedHeadAfterLease(git.ok(["ls-remote", deps.remote, `refs/heads/${branch}`]), head, branch);
    return moved === null ? "nothing" : finish("moved", [MOVED]);
  }
  return finish("pushed", lines);
}

/** `task-push <agent-dir> <kept-out-dir>`: the push job's step. The agent job's outputs come as TASK_* variables. */
export async function taskPushCommand(s: Settings, agentDir: string, keptDir: string): Promise<void> {
  const server = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/$/, "");
  const scratch = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "task-push-"));
  const clone = join(scratch, "clone");
  mkdirSync(clone);
  const deps: PushDeps = {
    read: new GitHub(requireEnv("GITHUB_TOKEN")),
    write: new GitHub(requireEnv("APP_TOKEN")),
    repo: s.repo,
    botLogin: s.botLogin,
    git: gitRunner(clone, authEnv(server, requireEnv("APP_TOKEN"))),
    remote: `${server}/${s.repoFullName}.git`,
    scratch,
  };
  const env = (key: string) => process.env[key] ?? "";
  const outcome = await taskPush(deps, {
    taskFile: requireEnv("TASK_FILE"),
    run: requireEnv("TASK_RUN"),
    note: env("TASK_NOTE"),
    state: env("TASK_STATE") || "{}",
    result: env("TASK_RESULT") || "{}",
    pull: requireEnv("TASK_PULL"),
    head: requireEnv("TASK_HEAD"),
    agentDir,
    keptDir,
    runId: requireEnv("GITHUB_RUN_ID"),
  });
  setOutputs({ outcome });
  const notice = outcomeNotice(outcome);
  if (notice !== null) console.log(notice);
  appendSummary(`Task push: ${outcome}.`);
}

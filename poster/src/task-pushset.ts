// The push job's decisions (docs/task.md, "The push job"), kept apart from the git and GitHub calls in task-push.ts:
// what the export command's push.json says, which of its paths the push refuses and why, which commit of the target
// branch is the base the task writes on, and what a refused push with a lease means. Every function here is pure.

import type { TaskConfig } from "./task-config.ts";
import { packageJsonRefusal, pathRefusal, shown } from "./task-paths.ts";

/** One entry of push.json: a path's whole new content, or its removal. */
export type PushFile = { path: string; content: string } | { path: string; delete: true };

/** push.json: the base commit the export command resolved the set on, and the files it changes there. */
export interface PushSet {
  base: string;
  files: PushFile[];
}

export const MAX_PUSH_FILES = 200;
export const MAX_CONTENT_BYTES = 5 * 1024 * 1024;
const FULL_SHA = /^[0-9a-f]{40}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The entry `value`, or null when it is not exactly `{ path, content }` or `{ path, delete: true }` with a path. */
function pushFile(value: unknown): PushFile | null {
  if (!isRecord(value) || typeof value.path !== "string" || value.path === "") return null;
  const keys = Object.keys(value).sort().join(",");
  if (keys === "content,path" && typeof value.content === "string") return { path: value.path, content: value.content };
  if (keys === "delete,path" && value.delete === true) return { path: value.path, delete: true };
  return null;
}

/**
 * push.json read and checked as a whole: throws naming the problem when it is not JSON, not `{ base, files }` with a
 * full sha and a list, holds more than 200 entries, an entry of another shape, a path twice, or a content over 5 MiB.
 * A malformed set is never applied in part.
 */
export function readPushSet(text: string): PushSet {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`push.json is not JSON: ${(error as Error).message}`);
  }
  if (!isRecord(value)) throw new Error("push.json must be an object of base and files");
  const extra = Object.keys(value).find((key) => key !== "base" && key !== "files");
  if (extra !== undefined) throw new Error(`push.json has an unknown key: ${shown(extra)}`);
  if (typeof value.base !== "string" || !FULL_SHA.test(value.base)) throw new Error("push.json: base must be a full commit sha");
  if (!Array.isArray(value.files)) throw new Error("push.json: files must be a list");
  if (value.files.length > MAX_PUSH_FILES) throw new Error(`push.json changes ${value.files.length} files, more than the ${MAX_PUSH_FILES} a push may`);
  const files = value.files.map((entry: unknown, index: number) => {
    const file = pushFile(entry);
    if (file === null) throw new Error(`push.json: entry ${index} is not { path, content } or { path, delete: true }`);
    if ("content" in file && Buffer.byteLength(file.content) > MAX_CONTENT_BYTES) throw new Error(`push.json: \`${shown(file.path)}\` is over 5 MiB`);
    return file;
  });
  const twice = files.find((file, index) => files.findIndex((other) => other.path === file.path) !== index);
  if (twice !== undefined) throw new Error(`push.json names \`${shown(twice.path)}\` twice`);
  return { base: value.base, files };
}

/** The base commit's tree: the object type at a path ("blob", "tree", "commit" or null), its mode, and a blob's text. */
export interface BaseTree {
  typeAt(path: string): string | null;
  modeAt(path: string): string | null;
  read(path: string): string | null;
}

const REGULAR = "100644";

/** The proper ancestors of `path`, shortest first: `a` and `a/b` for `a/b/c.md`. */
const ancestors = (path: string) => path.split("/").slice(0, -1).map((_, index, segments) => segments.slice(0, index + 1).join("/"));

/** Why `path` cannot be a regular file in the base commit's tree, or null: a non-directory above it, or a tree or submodule at it. */
function treeRefusal(path: string, base: BaseTree): string | null {
  const blocked = ancestors(path).find((ancestor) => ![null, "tree"].includes(base.typeAt(ancestor)));
  if (blocked !== undefined) return `\`${shown(path)}\` is under \`${shown(blocked)}\`, which is not a directory in the base commit`;
  const type = base.typeAt(path);
  return type === null || type === "blob" ? null : `\`${shown(path)}\` is a ${type} in the base commit, not a file`;
}

/** Why the push may not write or delete `file`, from what the base holds at its path, or null. */
function fileRefusal(file: PushFile, base: BaseTree): string | null {
  const mode = base.modeAt(file.path);
  if (mode !== null && mode !== REGULAR) return `\`${shown(file.path)}\` had mode ${mode}: this task edits only regular files (${REGULAR})`;
  if ("delete" in file && mode === null) return `\`${shown(file.path)}\` is not in the base commit, so there is nothing to delete`;
  return null;
}

/** Why a change to a package.json is refused: it is new, deleted, or changes more than the task file's packageJsonKeys allow. */
function packageJsonChangeRefusal(file: PushFile, base: BaseTree, config: TaskConfig): string | null {
  if (!/(?:^|\/)package\.json$/.test(file.path)) return null;
  const before = base.read(file.path);
  if (before === null) return `\`${shown(file.path)}\` is new: this task edits only the keys its task file names in an existing package.json`;
  if ("delete" in file) return `\`${shown(file.path)}\` was deleted: this task edits only the keys its task file names in a package.json`;
  return packageJsonRefusal(before, file.content, config.packageJsonKeys);
}

/**
 * The paths of `files` the push refuses, each with its reason, in the order found. A path the task does not edit is
 * refused before anything at it is read; then a path the base's tree stands in the way of, one that was not a regular
 * file, a removal of a path that is not there, and a package.json change the task file does not allow. Last, each
 * pair of paths the set writes as a file and as a directory at once is refused, since git cannot hold both.
 */
export function pushSetRefusals(args: { files: PushFile[]; base: BaseTree; config: TaskConfig }): Map<string, string> {
  const { files, base, config } = args;
  const refused = new Map<string, string>();
  for (const file of files) {
    const reason = pathRefusal(file.path, config) ?? treeRefusal(file.path, base) ?? fileRefusal(file, base) ?? packageJsonChangeRefusal(file, base, config);
    if (reason !== null) refused.set(file.path, reason);
  }
  const written = new Set(files.filter((file) => "content" in file && !refused.has(file.path)).map((file) => file.path));
  for (const path of written) {
    const parent = ancestors(path).find((ancestor) => written.has(ancestor));
    if (parent === undefined) continue;
    if (!refused.has(parent)) refused.set(parent, `\`${shown(parent)}\` is written as a file while the set also writes \`${shown(path)}\` under it`);
    // `parent` is `path`'s shortest written ancestor, so `path` was never one itself: no reason is set for it yet.
    refused.set(path, `\`${shown(path)}\` is under \`${shown(parent)}\`, which the set also writes as a file`);
  }
  return refused;
}

/** A commit as the base rule reads it: author and committer names, and parents. */
export interface CommitInfo {
  author: string;
  committer: string;
  parents: string[];
}

/**
 * The base commit of a target branch whose tip is `head`: the head itself when `baseAuthor` wrote and committed it
 * with one parent, or the head's one parent when the head is `bot`'s own commit, written and committed by it, right on
 * such a commit. Anything else, a person's commit or a bot commit a person amended included, is null: someone else's.
 */
export function baseOf(args: { head: string; commit: (sha: string) => CommitInfo | null; baseAuthor: string; bot: string }): string | null {
  const { head, commit, baseAuthor, bot } = args;
  const by = (sha: string | undefined, name: string) => {
    const info = sha === undefined ? null : commit(sha);
    return info !== null && info.author === name && info.committer === name && info.parents.length === 1 ? info : null;
  };
  if (by(head, baseAuthor) !== null) return head;
  const parent = by(head, bot)?.parents[0];
  return parent !== undefined && by(parent, baseAuthor) !== null ? parent : null;
}

const LEASE_REJECTED = /! \[rejected\][^\n]*\((?:stale info|fetch first|non-fast-forward)\)|! \[remote rejected\][^\n]*\((?:cannot lock ref|incorrect old value)/;

/** Whether `git push --force-with-lease` output says the branch was not where the lease expected: it moved on the remote. */
export const leaseRejected = (output: string): boolean => LEASE_REJECTED.test(output);

/**
 * The head `git ls-remote <remote> refs/heads/<branch>` output names for `branch`, when it is a full sha other than
 * the `leased` one: the branch moved after the agent job read it. Null otherwise.
 */
export function movedHeadAfterLease(output: string, leased: string, branch: string): string | null {
  const line = output.split("\n").find((candidate) => candidate.endsWith(`\trefs/heads/${branch}`));
  const sha = line?.slice(0, -`\trefs/heads/${branch}`.length) ?? null;
  return sha !== null && FULL_SHA.test(sha) && sha !== leased ? sha : null;
}

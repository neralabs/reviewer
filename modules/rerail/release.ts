// Rerail module: the `core` range the base branch's `.rerail/rerail.json` names, for install.sh, which asks npm what
// is inside it. Only characters a semver range uses are let through, so the value can never be an npm spec such as a
// `github:` or `file:` one or a URL; npm reads the range itself.
//
//   node release.ts <base checkout>
//
// Prints the range, nothing when there is no such file, or a `::error::` line and exits 1.

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MANIFEST = ".rerail/rerail.json";
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_CORE_LENGTH = 256;
const RANGE = /^[0-9A-Za-z.\-+ <>=^~|*]+$/;

/**
 * The `core` range the base branch's `.rerail/rerail.json` names, or undefined when there is no such file. Other keys
 * are ignored, so a later Rerail can add some. Throws on a symlink, a file that isn't a regular one or is over 16 KiB,
 * or a missing `core`, or one with a character no semver range has.
 */
export function coreRange(baseDir: string): string | undefined {
  const folder = lstatSync(join(baseDir, ".rerail"), { throwIfNoEntry: false });
  if (!folder) return undefined;
  if (!folder.isDirectory()) throw new Error(`.rerail on the base branch is ${folder.isSymbolicLink() ? "a symbolic link" : "not a folder"}`);
  let fd: number;
  try {
    // O_NOFOLLOW: a symlink in place of the file is refused here, not followed.
    fd = openSync(join(baseDir, MANIFEST), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP" || code === "EMLINK") throw new Error(`${MANIFEST} on the base branch is a symbolic link`);
    throw new Error(`${MANIFEST} on the base branch can't be read: ${(err as Error).message}`);
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${MANIFEST} on the base branch is not a regular file`);
    if (stat.size > MAX_MANIFEST_BYTES) throw new Error(`${MANIFEST} on the base branch is over 16 KiB`);
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(`${MANIFEST} on the base branch is not JSON: ${(err as Error).message}`);
  }
  const shape = `${MANIFEST} on the base branch must be { "core": "<semver range>" }`;
  if (doc === null || typeof doc !== "object" || Array.isArray(doc) || !("core" in doc)) throw new Error(shape);
  const core = doc.core;
  if (typeof core !== "string" || core.length > MAX_CORE_LENGTH) throw new Error(`${shape}, a string of at most ${MAX_CORE_LENGTH} characters`);
  const range = core.trim();
  if (!RANGE.test(range)) throw new Error(`${MANIFEST} on the base branch: core ${JSON.stringify(core)} is not a semver range`);
  return range;
}

function main(): void {
  try {
    console.log(coreRange(process.argv[2] ?? "") ?? "");
  } catch (err) {
    console.log(`::error::${(err as Error).message}`);
    process.exit(1);
  }
}

// Node runs the main module from its real path, so a script reached through a symlinked folder (macOS's /var) still runs.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();

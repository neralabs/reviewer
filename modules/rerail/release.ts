// Rerail module: which @neralabs/rerail release install.sh installs when rerail_package and rerail_pack_tag are both
// empty. The pin (pin/package.json), unless the base branch's `.rerail/rerail.json` names a core range the pin is
// outside: then the newest release npm has inside that range. Ranges are read as npm reads them, without a
// dependency: a prerelease satisfies a range only when one of its comparators names a prerelease of the same
// major.minor.patch.
//
//   node release.ts <base checkout or ""> <pin>
//
// Prints the version to install, or a `::error::` line and exits 1. npm is asked from the current folder, the
// module's home: never from the change's checkout, whose `.npmrc` could point npm at another registry.

import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: (string | number)[];
}

const NUM = "0|[1-9]\\d*";
const IDENT = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
const VERSION = new RegExp(`^v?(${NUM})\\.(${NUM})\\.(${NUM})(?:-(${IDENT}))?(?:\\+${IDENT})?$`);

export function parseVersion(text: string): Version | undefined {
  const m = VERSION.exec(text.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [] };
}

const version = (major: number, minor: number, patch: number, pre: (string | number)[] = []): Version => ({ major, minor, patch, pre });

function comparePre(a: Version["pre"], b: Version["pre"]): number {
  if (!a.length || !b.length) return b.length - a.length; // a release sorts after its prereleases
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    if (typeof x === "number") return -1; // numeric identifiers sort before alphanumeric ones
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePre(a.pre, b.pre);
}

type Op = "<" | "<=" | ">" | ">=" | "=";
interface Comparator {
  op: Op;
  v: Version;
}
/** Comparators that all hold; one of a range's `||` alternatives. Empty holds for every release. */
type ComparatorSet = Comparator[];

/** A version with parts left out or wildcarded (`1`, `1.2`, `1.x`, `*`); undefined from the first wildcard on. */
interface Partial {
  major?: number;
  minor?: number;
  patch?: number;
  pre: (string | number)[];
}

const PART = "0|[1-9]\\d*|[xX*]";
const PARTIAL = new RegExp(`^v?(${PART})(?:\\.(${PART})(?:\\.(${PART})(?:-(${IDENT}))?(?:\\+${IDENT})?)?)?$`);

function parsePartial(text: string): Partial | undefined {
  const m = PARTIAL.exec(text);
  if (!m) return undefined;
  const parts = [m[1], m[2], m[3]].map((p) => (p === undefined || /^[xX*]$/.test(p) ? undefined : Number(p)));
  const wild = parts.indexOf(undefined);
  const [major, minor, patch] = wild === -1 ? parts : parts.map((p, i) => (i < wild ? p : undefined));
  if (m[4] && patch === undefined) return undefined;
  return { major, minor, patch, pre: m[4] ? parseVersion(`0.0.0-${m[4]}`)!.pre : [] };
}

/** Nothing satisfies it. */
const NONE: Comparator = { op: "<", v: version(0, 0, 0, [0]) };

/** One comparator as npm desugars it into plain ones. */
function desugar(op: string, p: Partial): ComparatorSet {
  const { major, minor, patch } = p;
  if (major === undefined) return op === "<" || op === ">" ? [NONE] : [];
  const full = minor !== undefined && patch !== undefined ? version(major, minor, patch, p.pre) : undefined;
  const floor = full ?? version(major, minor ?? 0, 0);
  // The first version past the partial: 2.0.0-0 for 1, 1.3.0-0 for 1.2.
  const pastPartial = minor === undefined ? version(major + 1, 0, 0, [0]) : version(major, minor + 1, 0, [0]);
  switch (op) {
    case "":
    case "=":
      return full ? [{ op: "=", v: full }] : [{ op: ">=", v: floor }, { op: "<", v: pastPartial }];
    case ">":
      return full ? [{ op: ">", v: full }] : [{ op: ">=", v: version(pastPartial.major, pastPartial.minor, 0) }];
    case ">=":
      return [{ op: ">=", v: floor }];
    case "<":
      return full ? [{ op: "<", v: full }] : [{ op: "<", v: version(major, minor ?? 0, 0, [0]) }];
    case "<=":
      return full ? [{ op: "<=", v: full }] : [{ op: "<", v: pastPartial }];
    case "~":
    case "~>":
      return [{ op: ">=", v: floor }, { op: "<", v: pastPartial }];
    case "^": {
      const ceiling =
        major > 0 || minor === undefined
          ? version(major + 1, 0, 0, [0])
          : minor > 0 || patch === undefined
            ? version(0, minor + 1, 0, [0])
            : version(0, 0, patch + 1, [0]);
      return [{ op: ">=", v: floor }, { op: "<", v: ceiling }];
    }
    default:
      throw new Error(`unknown operator ${op}`);
  }
}

function parseSet(text: string): ComparatorSet | undefined {
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
  if (hyphen) {
    const from = parsePartial(hyphen[1]!);
    const to = parsePartial(hyphen[2]!);
    if (!from || !to) return undefined;
    return [...(from.major === undefined ? [] : desugar(">=", from)), ...(to.major === undefined ? [] : desugar("<=", to))];
  }
  const set: ComparatorSet = [];
  for (const token of text.replace(/(<=|>=|<|>|=|~>|~|\^)\s+/g, "$1").split(/\s+/).filter(Boolean)) {
    const m = /^(<=|>=|<|>|=|~>|~|\^)?(.*)$/.exec(token)!;
    const partial = parsePartial(m[2]!);
    if (!partial) return undefined;
    set.push(...desugar(m[1] ?? "", partial));
  }
  return set;
}

/** A semver range as npm reads it (`>=0.3.0`, `^0.3.0`, `0.3.x`, `0.2.0 - 0.3`, `a || b`), or undefined when it isn't one. */
export function parseRange(range: string): ComparatorSet[] | undefined {
  const sets = range.split("||").map((s) => parseSet(s.trim()));
  return sets.every((s) => s !== undefined) ? (sets as ComparatorSet[]) : undefined;
}

function holds({ op, v }: Comparator, x: Version): boolean {
  const c = compareVersions(x, v);
  return op === "<" ? c < 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : op === ">=" ? c >= 0 : c === 0;
}

export function satisfies(text: string, range: string, options: { includePrerelease?: boolean } = {}): boolean {
  const x = parseVersion(text);
  const sets = parseRange(range);
  if (!x || !sets) return false;
  return sets.some(
    (set) =>
      set.every((c) => holds(c, x)) &&
      (options.includePrerelease === true ||
        !x.pre.length ||
        set.some(({ v }) => v.pre.length > 0 && v.major === x.major && v.minor === x.minor && v.patch === x.patch)),
  );
}

/** The newest of `versions` inside `range`, or undefined when none is. */
export function maxSatisfying(versions: readonly string[], range: string): string | undefined {
  let best: { text: string; v: Version } | undefined;
  for (const text of versions) {
    const v = parseVersion(text);
    if (v && satisfies(text, range) && (!best || compareVersions(v, best.v) > 0)) best = { text, v };
  }
  return best?.text;
}

const MANIFEST = ".rerail/rerail.json";
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_CORE_LENGTH = 256;

/**
 * The `core` range the base branch's `.rerail/rerail.json` names, or undefined when there is no such file. Extra keys
 * are ignored here so a future manifest field paired with a higher `core` installs the newer Rerail instead of failing
 * before install. Throws on a symlink, a file that isn't a regular one or is over 16 KiB, or a missing/invalid `core`.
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
  if (!range || /[\u0000-\u001f\u007f-\u009f]/.test(range) || !parseRange(range)) throw new Error(`${MANIFEST} on the base branch: core ${JSON.stringify(core)} is not a semver range`);
  return range;
}

/** Every version of @neralabs/rerail npm has (`npm view … versions --json`), asked from `cwd`. */
export function publishedVersions(cwd: string): string[] {
  let out: string;
  try {
    out = execFileSync(process.env.NPM_BIN || "npm", ["view", "@neralabs/rerail", "versions", "--json"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    throw new Error(`npm view @neralabs/rerail versions failed (exit ${e.status ?? "?"}): ${(e.stderr ?? "").trim().slice(0, 300)}`);
  }
  const parsed = JSON.parse(out) as unknown;
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter((v): v is string => typeof v === "string");
}

/**
 * The release to install: `pin`, unless `baseDir`'s `.rerail/rerail.json` names a core range it is outside; then the
 * newest of `published()` inside the range. Throws when none is.
 */
export function releaseFor(baseDir: string, pin: string, published: () => readonly string[]): string {
  const range = baseDir ? coreRange(baseDir) : undefined;
  if (range === undefined || satisfies(pin, range, { includePrerelease: true })) return pin;
  const best = maxSatisfying(published(), range);
  if (best === undefined) throw new Error(`the base branch's ${MANIFEST} needs Rerail ${range}, and npm has no @neralabs/rerail release in that range`);
  console.error(`Rerail module: the base branch's ${MANIFEST} needs Rerail ${range}, which the pinned ${pin} is outside, so ${best}, the newest release in it, is installed`);
  return best;
}

function main(): void {
  const [baseDir = "", pin = ""] = process.argv.slice(2);
  try {
    console.log(releaseFor(baseDir, pin, () => publishedVersions(process.cwd())));
  } catch (err) {
    console.log(`::error::${(err as Error).message}`);
    process.exit(1);
  }
}

// Node runs the main module from its real path, so a script reached through a symlinked folder (macOS's /var) still runs.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();

// The path rules the task workflow's push job applies to a push set: which paths a task may write (the task file's
// editablePaths, never a path whose shape says nothing plain of where it lands) and which package.json keys it may
// change, to what (packageJsonKeys). Pure: the push job reads the files and passes their text in. A reason is public,
// in the task's status comment, so it shows a path safely (`shown`) and never a value the model wrote.

import { posix } from "node:path";
import type { PackageJsonKeyRule, TaskConfig } from "./task-config.ts";

/** A path segment that says nothing plain of where it lands: empty, `.` or `..`, `.git` in any case or with trailing dots or spaces, or a Windows short name (`~1`). */
const unsafeSegment = (segment: string) => ["", ".", ".."].includes(segment) || /^\.git[. ]*$/i.test(segment) || /~\d/.test(segment);

/** Whether `path` leaves its folder or is not plainly one path: absolute, an unsafe segment, a control character, a backslash or a colon. */
export const escapes = (path: string): boolean => path.startsWith("/") || /[\u0000-\u001F\u007F\\:]/.test(path) || path.split("/").some(unsafeSegment);

/** `name` (a path or key from the model's edits) as a reason shows it on one line in backticks: control characters, backticks, `<` and `>` as `?`, at most 200 characters. */
export function shown(name: string): string {
  const plain = name.replace(/[\u0000-\u001F\u007F-\u009F`<>]/g, "?");
  return plain.length > 200 ? `${plain.slice(0, 199)}…` : plain;
}

/** Whether `path` matches at least one of `patterns` without `!` and none with it (`path.posix.matchesGlob`); order does not matter. */
export function editablePath(path: string, patterns: string[]): boolean {
  const negated = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  const allowed = patterns.filter((pattern) => !pattern.startsWith("!"));
  return allowed.some((pattern) => posix.matchesGlob(path, pattern)) && !negated.some((pattern) => posix.matchesGlob(path, pattern));
}

/** Why the task may not write `path`, or null. */
export function pathRefusal(path: string, config: TaskConfig): string | null {
  return !escapes(path) && editablePath(path, config.editablePaths) ? null : `\`${shown(path)}\` is not a path this task edits (the task file's editablePaths)`;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** A `repository.directory`: a plain relative path, its segments letters, digits, `.`, `_`, `@` and `-`, never `.` or `..`. */
const plainDirectory = (directory: unknown) => typeof directory === "string" && /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*$/.test(directory) && !directory.split("/").some((segment) => segment === "." || segment === "..");

/** Whether `value` is a `repository` naming `repo` in a form npm reads: a URL string, or `{ type: "git", url, directory? }`. */
function sameRepository(value: unknown, repo: string): boolean {
  const urls = [`git+https://github.com/${repo}.git`, `https://github.com/${repo}`, `github:${repo}`];
  if (typeof value === "string") return urls.includes(value);
  if (!isObject(value)) return false;
  const known = Object.keys(value).every((key) => ["type", "url", "directory"].includes(key));
  return known && value.type === "git" && urls.includes(value.url as string) && (!Object.hasOwn(value, "directory") || plainDirectory(value.directory));
}

/** Whether `value` is a list of at most `maxItems` strings, each `itemLength` characters long (counted as code points). */
const stringList = (value: unknown, { maxItems, itemLength: [min, max] }: { maxItems: number; itemLength: [number, number] }) =>
  Array.isArray(value) && value.length <= maxItems && value.every((item) => typeof item === "string" && [...item].length >= min && [...item].length <= max);

function keyAllows(rule: PackageJsonKeyRule, value: unknown): boolean {
  return rule.type === "repository" ? sameRepository(value, rule.repo) : stringList(value, rule);
}

function keyRefusal(name: string, rule: PackageJsonKeyRule): string {
  if (rule.type === "repository") return `package.json \`${shown(name)}\` may change only to https://github.com/${rule.repo}, in a form npm reads`;
  return `package.json \`${shown(name)}\` must be a list of at most ${rule.maxItems} strings of ${rule.itemLength[0]} to ${rule.itemLength[1]} characters each`;
}

function parsedObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Why the task may not change a package.json from `before` to `after` (their texts), or null: the first key not in
 * `keys` that differs (added or removed included), else the first of `keys` that changed to a value its rule refuses
 * (removed included). Own keys only, so a `__proto__` key counts. A key that did not change is left alone.
 */
export function packageJsonRefusal(before: string, after: string, keys: Record<string, PackageJsonKeyRule>): string | null {
  const [was, now] = [parsedObject(before), parsedObject(after)];
  if (was === null || now === null) return "package.json is not a JSON object";
  const own = (object: Record<string, unknown>, name: string) => (Object.hasOwn(object, name) ? object[name] : undefined);
  const changed = (name: string) => Object.hasOwn(was, name) !== Object.hasOwn(now, name) || JSON.stringify(own(was, name)) !== JSON.stringify(own(now, name));
  const other = [...new Set([...Object.keys(was), ...Object.keys(now)])].find((name) => !Object.hasOwn(keys, name) && changed(name));
  if (other !== undefined) return `package.json \`${shown(other)}\` is not a key this task edits`;
  const refused = Object.entries(keys).find(([name, rule]) => changed(name) && !keyAllows(rule, own(now, name)));
  return refused === undefined ? null : keyRefusal(...refused);
}

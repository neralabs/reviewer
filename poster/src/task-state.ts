// A task run's state and the comment that carries it to the next run (docs/task.md, "The contract"). The plan command's
// task.json and the export command's result.json give the state; the push job writes it as HTML-comment markers after
// the status text, adds the digest of the kept set and status, and the id of the run that wrote it. Every value is
// checked before it reaches a marker or the commit subject, and the status text, which the model wrote, is shown with
// sanitizeModelText, so it can neither forge a marker nor notify anyone.

import { createHash } from "node:crypto";
import type { TaskConfig } from "./task-config.ts";
import { sanitizeModelText } from "./text.ts";

export interface TaskPlan {
  run: "model" | "apply" | "none";
  note: string;
  state: Record<string, string>;
  maxTurns?: number;
}

/** A state value: plain enough for an HTML comment, a commit subject and a step output. "" removes the marker. */
const VALUE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const RUNS = ["model", "apply", "none"];
const SUBJECT_FIELD = /\{([^}:]*)(?::(\d+))?\}/g;

function checkedState(state: unknown, config: TaskConfig, where: string): Record<string, string> {
  if (state === null || typeof state !== "object" || Array.isArray(state)) throw new Error(`${where}: state must be an object`);
  for (const [name, value] of Object.entries(state)) {
    if (!config.comment.state.includes(name)) throw new Error(`${where}: state names ${name}, which the task file's comment.state does not list`);
    if (typeof value !== "string" || (value !== "" && !VALUE.test(value))) throw new Error(`${where}: state ${name} is not a plain value: ${JSON.stringify(value).slice(0, 120)}`);
  }
  return state as Record<string, string>;
}

/** The plan command's task.json, checked against the task file and the `maxTurns` input: throws naming the problem. */
export function parseTaskPlan(json: string, config: TaskConfig, maxTurns: number): TaskPlan {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(json) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`task.json is not JSON: ${(error as Error).message}`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("task.json must be an object");
  const unknown = Object.keys(value).find((key) => !["run", "note", "state", "maxTurns"].includes(key));
  if (unknown !== undefined) throw new Error(`task.json has an unknown key: ${unknown}`);
  if (!RUNS.includes(value.run as string)) throw new Error(`task.json: run must be one of ${RUNS.join(", ")}`);
  if (typeof value.note !== "string" || value.note.length > 500 || /[\r\n]/.test(value.note)) throw new Error("task.json: note must be one line of at most 500 characters");
  const turns = value.maxTurns;
  if (turns !== undefined && (!Number.isInteger(turns) || (turns as number) < 1 || (turns as number) > maxTurns)) throw new Error(`task.json: maxTurns must be an integer from 1 to ${maxTurns}`);
  const plan: TaskPlan = { run: value.run as TaskPlan["run"], note: value.note, state: checkedState(value.state, config, "task.json") };
  return turns === undefined ? plan : { ...plan, maxTurns: turns as number };
}

/** The run's state: the plan's, with the export's result.json `result` values winning name by name; every value checked. */
export function mergedState(plan: Record<string, string>, result: Record<string, string>, config: TaskConfig): Record<string, string> {
  return checkedState({ ...checkedState(plan, config, "task.json"), ...checkedState(result, config, "result.json") }, config, "state");
}

/** The commit subject `template` with each `{name}` or `{name:N}` (its first N characters) filled from `state`. */
export function commitSubject(template: string, state: Record<string, string>): string {
  return template.replace(SUBJECT_FIELD, (_, name: string, length?: string) => {
    const value = state[name] ?? "";
    if (value === "") throw new Error(`the commit subject needs the state ${name}, which this run has none of`);
    return length === undefined ? value : value.slice(0, Number(length));
  });
}

/** `value` as JSON with every object's keys sorted, recursively, undefined keys dropped, and no whitespace. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).filter((key) => object[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

/** The sha256, in hex, of the canonical JSON of `{ edits: kept, status }`: the same as rerail's runDigest. */
export function digest(kept: unknown, status: string): string {
  return createHash("sha256").update(canonicalJson({ edits: kept, status })).digest("hex");
}

const markerLine = (marker: string, name: string, value: string) => `<!-- ${marker}-${name}: ${value} -->`;

/** The value of the `name` marker in a task comment's `body`, or null. Only a marker on a line of its own counts. */
export function readMarker(body: string, marker: string, name: string): string | null {
  const line = body.split("\n").find((candidate) => candidate.startsWith(`<!-- ${marker}-${name}: `) && candidate.endsWith(" -->"));
  const value = line?.slice(`<!-- ${marker}-${name}: `.length, -" -->".length) ?? null;
  return value !== null && VALUE.test(value) ? value : null;
}

/** Whether `body` is a task's comment: its first line is the header `<!-- <marker> -->`. */
export const isTaskComment = (body: string, marker: string): boolean => body.split("\n", 1)[0] === `<!-- ${marker} -->`;

/**
 * The task comment: the header, the status text, the notes, a `### Push` section when `push` has lines, then the
 * state markers (an empty value has none), the digest (none when null) and the id of the run that wrote it.
 */
export function commentBody(args: { marker: string; status: string; notes: string[]; push: string[]; state: Record<string, string>; digest: string | null; runId: string }): string {
  const { marker, status, notes, push, state, runId } = args;
  const markers = [
    ...Object.entries(state).filter(([, value]) => value !== "").map(([name, value]) => markerLine(marker, name, value)),
    ...(args.digest === null ? [] : [markerLine(marker, "digest", args.digest)]),
    markerLine(marker, "run", runId),
  ];
  const parts = [
    `<!-- ${marker} -->\n${sanitizeModelText(status.trimEnd())}`,
    ...(notes.length === 0 ? [] : [sanitizeModelText(notes.join("\n"))]),
    ...(push.length === 0 ? [] : [`### Push\n\n${sanitizeModelText(push.map((line) => `- ${line}`).join("\n"))}`]),
    markers.join("\n"),
  ];
  return `${parts.join("\n\n")}\n`;
}

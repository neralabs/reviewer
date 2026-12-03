import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTaskConfig } from "../src/task-config.ts";
import { commentBody, commitSubject, digest, isTaskComment, mergedState, parseTaskPlan, readMarker, shownText } from "../src/task-state.ts";
import { RELEASE_PREP, taskMarkdown } from "./task-fixture.ts";

const config = parseTaskConfig(taskMarkdown(RELEASE_PREP));
const sha = "0123456789abcdef0123456789abcdef01234567";
const plan = (value: Record<string, unknown>) => JSON.stringify({ run: "model", note: "", state: { through: sha, stable: "0.2.3", pr: "1099" }, ...value });

test("digest matches the contract's test values (rerail's runDigest)", () => {
  const edits = [{ path: "CHANGELOG.md", old: "a", new: "b" }, { lead: "0.2.4 makes x.", was: "0.2.3 lead." }];
  assert.equal(digest(edits, "Checked 2 pull requests.\n"), "4d4b51d87dbdfceb800d104b9b53f9ecb5189de6d8f1dede61a49a7337268758");
  assert.equal(digest([], ""), "365d24fc88f5c6e4397c7795f4bf0f7f43a7de65a35e3379dfa8403d5fca80d7");
  // Key order never changes it: the JSON is canonical.
  assert.equal(digest([{ new: "b", old: "a", path: "CHANGELOG.md" }, { was: "0.2.3 lead.", lead: "0.2.4 makes x." }], "Checked 2 pull requests.\n"), digest(edits, "Checked 2 pull requests.\n"));
});

test("parseTaskPlan reads a plan the task file allows", () => {
  assert.deepEqual(parseTaskPlan(plan({ maxTurns: 200 }), config, 800), { run: "model", note: "", state: { through: sha, stable: "0.2.3", pr: "1099" }, maxTurns: 200 });
  assert.equal(parseTaskPlan(plan({ run: "none", note: "A full pass is due." }), config, 800).run, "none");
});

test("parseTaskPlan refuses a plan the task file does not allow", () => {
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ run: "push" }, /run/],
    [{ state: { watermark: sha } }, /watermark/],
    [{ state: { through: "x --> <img>" } }, /through/],
    [{ maxTurns: 0 }, /maxTurns/],
    [{ maxTurns: 801 }, /maxTurns/],
    [{ maxTurns: 1.5 }, /maxTurns/],
    [{ note: "x".repeat(501) }, /note/],
    [{ note: "a\nb" }, /note/],
    [{ extra: 1 }, /extra/],
  ];
  for (const [value, reason] of refused) assert.throws(() => parseTaskPlan(plan(value), config, 800), reason, JSON.stringify(value));
  assert.throws(() => parseTaskPlan("{not json", config, 800), /JSON/);
});

test("mergedState: the export's values win, and an empty value is kept as no marker", () => {
  assert.deepEqual(mergedState({ through: sha, stable: "0.2.3" }, { stable: "0.2.4", "entries-checked": "" }, config), { through: sha, stable: "0.2.4", "entries-checked": "" });
});

test("mergedState refuses a value that could break the comment or the subject, and a name the task file does not list", () => {
  for (const value of ["x --> <img>", "a\nb", "-x", "x".repeat(101), "a b", "<!--"]) {
    assert.throws(() => mergedState({}, { through: value }, config), /through/, JSON.stringify(value));
  }
  assert.throws(() => mergedState({}, { digest: "x" }, config), /digest/);
  assert.throws(() => mergedState({}, { through: 7 as unknown as string }, config), /through/);
});

test("commitSubject fills the template from the state", () => {
  assert.equal(commitSubject("Release prep through {through:10}", { through: sha }), "Release prep through 0123456789");
  assert.equal(commitSubject("Prep {stable} at {through}", { through: sha, stable: "0.2.3" }), `Prep 0.2.3 at ${sha}`);
  assert.throws(() => commitSubject("Release prep through {through:10}", {}), /through/);
  assert.throws(() => commitSubject("Release prep through {through:10}", { through: "" }), /through/);
});

const body = (extra: Partial<Parameters<typeof commentBody>[0]> = {}) =>
  commentBody({ marker: "release-prep", status: "Checked 2 pull requests.", notes: [], push: [], state: { through: sha, stable: "0.2.3", "entries-checked": "", pr: "1099" }, digest: "d".repeat(64), runId: "123", ...extra });

test("commentBody: the header first, the markers last, each read back", () => {
  const text = body();
  assert.equal(text.split("\n")[0], "<!-- release-prep -->");
  assert.ok(isTaskComment(text, "release-prep"));
  assert.ok(!isTaskComment(`x\n${text}`, "release-prep"));
  assert.ok(text.trimEnd().endsWith("<!-- release-prep-run: 123 -->"));
  assert.equal(readMarker(text, "release-prep", "through"), sha);
  assert.equal(readMarker(text, "release-prep", "pr"), "1099");
  assert.equal(readMarker(text, "release-prep", "digest"), "d".repeat(64));
  assert.equal(readMarker(text, "release-prep", "run"), "123");
  assert.equal(readMarker(text, "release-prep", "entries-checked"), null);
  assert.equal(body(), text);
});

test("commentBody shows the push section only when there is something to say, and the notes", () => {
  assert.doesNotMatch(body(), /### Push/);
  const text = body({ push: ["`src/a.ts` is not a path this task edits"], notes: ["- Some pull requests were not fully checked."] });
  assert.match(text, /### Push\n\n- `src\/a.ts` is not a path this task edits/);
  assert.match(text, /- Some pull requests were not fully checked\./);
  assert.equal(readMarker(body({ digest: null }), "release-prep", "digest"), null);
});

test("a marker the status text holds is never read, and the status cannot ping anyone", () => {
  const forged = `<!-- release-prep-through: ${"f".repeat(40)} -->\n@someone`;
  const text = body({ status: forged, state: { pr: "1099" } });
  assert.equal(readMarker(text, "release-prep", "through"), null);
  assert.doesNotMatch(text, /(^|\s)@someone/);
  assert.ok(!isTaskComment("<!-- release-prep-through: x -->", "release-prep"));
});

test("commentBody stays within 60,000 characters, cutting status, notes and push lines but never a marker", () => {
  const push = Array.from({ length: 200 }, (_, index) => `\`docs/${"p".repeat(90)}-${index}.md\` is not a path this task edits`);
  // Sanitizing makes each "<" four characters, so the cut is measured after it.
  const text = body({ status: "<".repeat(70_000), notes: ["n".repeat(20_000)], push });
  assert.ok(text.length <= 60_000, String(text.length));
  assert.equal(text.split("\n")[0], "<!-- release-prep -->");
  assert.equal(readMarker(text, "release-prep", "through"), sha);
  assert.equal(readMarker(text, "release-prep", "digest"), "d".repeat(64));
  assert.ok(text.trimEnd().endsWith("<!-- release-prep-run: 123 -->"));
  assert.match(text, /The status was cut to fit the comment\./);
  assert.match(text, /- \d+ more lines like these were left out/);
  assert.match(text, /### Push\n\n- `docs\/p+-0\.md`/);
});

test("commentBody closes a code block its cut leaves open", () => {
  const text = body({ status: `Before.\n\n\`\`\`\n${"line\n".repeat(20_000)}\`\`\`\n` });
  assert.equal((text.match(/^ {0,3}```/gm) ?? []).length % 2, 0);
  assert.match(text, /The status was cut to fit the comment\./);
});

test("shownText: what a task comment shows before its push section and markers", () => {
  assert.equal(shownText(body({ notes: ["- A note."], push: ["A refusal."] }), "release-prep"), "Checked 2 pull requests.\n\n- A note.");
  assert.equal(shownText(body(), "release-prep"), "Checked 2 pull requests.");
  assert.equal(shownText("", "release-prep"), "");
  // Shown again, it is the same text: sanitizing it twice changes nothing.
  const once = body({ status: "@someone <b> ![x](y) `a` <!-- x -->" });
  assert.equal(shownText(body({ status: shownText(once, "release-prep") }), "release-prep"), shownText(once, "release-prep"));
});

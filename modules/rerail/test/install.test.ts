import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPT = new URL("../install.sh", import.meta.url).pathname;
const RELEASE = new URL("../release.ts", import.meta.url).pathname;
// Our own committed pin; the test of the default checks that it is an exact version.
const pinFile = JSON.parse(readFileSync(new URL("../pin/package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
const PIN = pinFile.dependencies["@neralabs/rerail"];

/**
 * Runs modules/rerail/install.sh with fake curl, npm and rerail first on PATH. Each logs its arguments; curl also
 * logs the header file it was given and writes the --output file, or fails when FAKE_CURL_FAIL is set. `npm view`
 * prints FAKE_NPM_VERSIONS. `rerail packs add <id>@canary` fails as npm does for a tag with no version for each id in
 * FAKE_NO_CANARY, and every `rerail packs add` fails otherwise with FAKE_PACKS_FAIL. With `pin`, a copy of the script
 * runs beside that as its pin/package.json.
 */
function run(env: Record<string, string>, pin?: string) {
  const dir = mkdtempSync(join(tmpdir(), "install-rerail-"));
  const script = pin === undefined ? SCRIPT : join(dir, "module", "install.sh");
  if (pin !== undefined) {
    mkdirSync(join(dir, "module", "pin"), { recursive: true });
    copyFileSync(SCRIPT, script);
    copyFileSync(RELEASE, join(dir, "module", "release.ts"));
    writeFileSync(join(dir, "module", "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(dir, "module", "pin", "package.json"), pin);
  }
  const log = join(dir, "calls.log");
  const fake = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  fake(
    "curl",
    `[ -n "\${FAKE_CURL_FAIL:-}" ] && exit 22
while [ $# -gt 0 ]; do
  case "$1" in
    --header) echo "header-file $(cat "\${2#@}")" >> "${log}"; shift ;;
    --output) echo tarball > "$2"; shift ;;
  esac
  shift
done`,
  );
  fake(
    "npm",
    `echo "npm-env \${RESULTS_SINK_TOKEN:-unset} \${RERAIL_PACKAGE_URL:-unset}" >> "${log}"
if [ "$1" = view ]; then
  if [ "$2" = "@neralabs/rerail@canary" ]; then
    if [ -n "\${FAKE_ENGINE_VIEW_FAIL:-}" ]; then echo '{"error":{"code":"E500"}}' >&2; exit 1; fi
    if [ -n "\${FAKE_NO_ENGINE_CANARY:-}" ]; then echo '{"error":{"code":"E404"}}'; exit 1; fi
    printf '"0.3.1-canary.1"\\n'; exit 0
  fi
  printf '%s\\n' "\${FAKE_NPM_VERSIONS:-[]}"; exit 0
fi`,
  );
  fake(
    "rerail",
    `for id in \${FAKE_NO_CANARY:-}; do
  if [ "$*" = "packs add $id@canary" ]; then
    echo "npm error code ETARGET" >&2
    echo "npm error notarget No matching version found for @neralabs/rerail-pack-$id@canary." >&2
    exit 1
  fi
done
if [ "$1" = packs ] && [ -n "\${FAKE_PACKS_FAIL:-}" ]; then echo "npm error code EACCES" >&2; exit 1; fi`,
  );
  const res = spawnSync("bash", [script], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, ...env },
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    // nothing ran
  }
  rmSync(dir, { recursive: true, force: true });
  return { status: res.status, out: res.stdout + res.stderr, calls };
}

const REMOTE = { RESULTS_SINK_URL: "https://sink.example/", RESULTS_SINK_TOKEN: "tok-123" };

test("an npm spec or URL installs as given, then each pack is added", () => {
  const { status, calls } = run({ RERAIL_PACKAGE: "@neralabs/rerail@0.2.0", RERAIL_PACKS: "rerail example/node" });
  assert.equal(status, 0);
  assert.deepEqual(calls, ["npm install --global @neralabs/rerail@0.2.0", "npm-env unset unset", "rerail --version", "rerail packs add rerail", "rerail packs add example/node"]);
});

test("with rerail_pack_tag each pack is added at that npm dist-tag, and a tag that isn't one is refused", () => {
  const tagged = run({ RERAIL_PACKAGE: "@neralabs/rerail@next", RERAIL_PACKS: "complexity typescript", RERAIL_PACK_TAG: "next" });
  assert.equal(tagged.status, 0, tagged.out);
  assert.deepEqual(tagged.calls.slice(-2), ["rerail packs add complexity@next", "rerail packs add typescript@next"]);
  for (const tag of ["0.2.0", "^0.2.0", "next tag", "--ignore-scripts=false"]) {
    const refused = run({ RERAIL_PACKS: "complexity", RERAIL_PACK_TAG: tag });
    assert.equal(refused.status, 1, tag);
    assert.match(refused.out, /rerail_pack_tag must be an npm dist-tag/);
    assert.ok(!refused.calls.some((c) => c.startsWith("rerail packs")), tag);
  }
});

test("the secret RERAIL_PACKAGE_URL wins over the input, even a remote: one", () => {
  const { status, calls } = run({ RERAIL_PACKAGE: "remote:0.2.0", RERAIL_PACKAGE_URL: "https://files.example/r.tgz", ...REMOTE });
  assert.equal(status, 0);
  assert.equal(calls[0], "npm install --global https://files.example/r.tgz");
  assert.ok(!calls.some((c) => c.startsWith("curl")));
});

test("remote:<version> downloads from the remote with the token in a header file, then installs the file", () => {
  const { status, calls, out } = run({ RERAIL_PACKAGE: "remote:0.1.1-w2.0", ...REMOTE });
  assert.equal(status, 0, out);
  const curl = calls.find((c) => c.startsWith("curl "))!;
  assert.match(curl, / https:\/\/sink\.example\/v1\/packages\/rerail\/0\.1\.1-w2\.0\.tgz$/);
  assert.match(curl, /--proto =https/);
  assert.doesNotMatch(curl, /tok-123/); // not on the command line
  assert.ok(calls.includes("header-file Authorization: Bearer tok-123"));
  assert.match(calls.find((c) => c.startsWith("npm "))!, /^npm install --global .*\/rerail-0\.1\.1-w2\.0\.tgz$/);
  assert.ok(calls.includes("npm-env unset unset"), "npm and install scripts don't see the secrets");
});

test("remote:<version> refuses an odd version, missing secrets, plain http and a failed download", () => {
  for (const [env, message] of [
    [{ RERAIL_PACKAGE: "remote:../../x", ...REMOTE }, /plain version/],
    [{ RERAIL_PACKAGE: "remote:", ...REMOTE }, /plain version/],
    [{ RERAIL_PACKAGE: "remote:0.2.0" }, /needs the secrets/],
    [{ RERAIL_PACKAGE: "remote:0.2.0", ...REMOTE, RESULTS_SINK_URL: "http://sink.example" }, /must be https/],
    [{ RERAIL_PACKAGE: "remote:0.2.0", ...REMOTE, FAKE_CURL_FAIL: "1" }, /could not download Rerail 0\.2\.0 from the results sink \(curl exit 22\)/],
  ] as const) {
    const { status, out, calls } = run(env);
    assert.equal(status, 1, out);
    assert.match(out, message);
    assert.doesNotMatch(out, /tok-123/);
    assert.ok(!calls.some((c) => c.startsWith("npm ")));
  }
});

test("no package and no secret installs the pinned release", () => {
  assert.match(PIN ?? "", /^\d+\.\d+\.\d+$/);
  const { status, calls, out } = run({});
  assert.equal(status, 0, out);
  assert.equal(calls[0], `npm install --global @neralabs/rerail@${PIN}`);
});

test("no package, and a pin that names no exact version, is an error", () => {
  for (const pin of ["{}", JSON.stringify({ dependencies: { "@neralabs/rerail": "^0.1.5" } }), "not json"]) {
    const { status, out, calls } = run({}, pin);
    assert.equal(status, 1, pin);
    assert.match(out, /pins no exact @neralabs\/rerail version/);
    assert.ok(!calls.some((c) => c.startsWith("npm ")));
  }
});

test("with rerail_pack_tag and rerail_package empty, Rerail itself installs at the tag, falling back canary -> next when absent", () => {
  for (const tag of ["next", "canary"]) {
    const { status, calls, out } = run({ RERAIL_PACKS: "complexity", RERAIL_PACK_TAG: tag, ...REMOTE });
    assert.equal(status, 0, out);
    assert.ok(calls.includes(`npm install --global @neralabs/rerail@${tag}`), calls.join("\n"));
    assert.ok(calls.filter((c) => c.startsWith("npm-env ")).every((c) => c === "npm-env unset unset"), "npm never sees sink secrets");
    assert.equal(calls.at(-1), `rerail packs add complexity@${tag}`);
  }
  // At canary with no canary dist-tag published yet, falls back to next.
  const fallback = run({ RERAIL_PACKS: "complexity", RERAIL_PACK_TAG: "canary", FAKE_NO_ENGINE_CANARY: "1", FAKE_NO_CANARY: "complexity" });
  assert.equal(fallback.status, 0, fallback.out);
  assert.ok(fallback.calls.includes("npm install --global @neralabs/rerail@next"), fallback.calls.join("\n"));
  assert.match(fallback.out, /@neralabs\/rerail has no version on npm's canary tag, so @neralabs\/rerail@next is installed/);
  // Non-404 registry error still fails instead of silently falling back.
  const failed = run({ RERAIL_PACK_TAG: "canary", FAKE_ENGINE_VIEW_FAIL: "1" });
  assert.equal(failed.status, 1);
  assert.ok(!failed.calls.some((c) => c.startsWith("npm install")));
  // A refused tag installs nothing.
  const refused = run({ RERAIL_PACK_TAG: "^0.3.0" });
  assert.equal(refused.status, 1);
  assert.ok(!refused.calls.some((c) => c.startsWith("npm ")));
});

test("rerail_package, or the secret, still decides Rerail with rerail_pack_tag set", () => {
  const given = run({ RERAIL_PACKAGE: "@neralabs/rerail@0.2.7", RERAIL_PACKS: "complexity", RERAIL_PACK_TAG: "canary" });
  assert.equal(given.status, 0, given.out);
  assert.equal(given.calls[0], "npm install --global @neralabs/rerail@0.2.7");
  assert.equal(given.calls.at(-1), "rerail packs add complexity@canary");
  const secret = run({ RERAIL_PACKAGE_URL: "https://files.example/r.tgz", RERAIL_PACK_TAG: "next" });
  assert.equal(secret.calls[0], "npm install --global https://files.example/r.tgz");
});

test("at canary, a pack with no version there is added at next; any other failure stops the install", () => {
  const { status, calls, out } = run({ RERAIL_PACKS: "complexity typescript", RERAIL_PACK_TAG: "canary", FAKE_NO_CANARY: "typescript" });
  assert.equal(status, 0, out);
  assert.deepEqual(calls.filter((c) => c.startsWith("rerail packs")), ["rerail packs add complexity@canary", "rerail packs add typescript@canary", "rerail packs add typescript@next"]);
  assert.match(out, /typescript has no version on npm's canary tag, so it is added at next/);
  const failed = run({ RERAIL_PACKS: "complexity typescript", RERAIL_PACK_TAG: "canary", FAKE_PACKS_FAIL: "1" });
  assert.equal(failed.status, 1);
  assert.match(failed.out, /EACCES/);
  assert.deepEqual(failed.calls.filter((c) => c.startsWith("rerail packs")), ["rerail packs add complexity@canary"]);
  // Only canary falls back: at next, a pack with no version there fails the install.
  const atNext = run({ RERAIL_PACKS: "typescript", RERAIL_PACK_TAG: "next", FAKE_PACKS_FAIL: "1" });
  assert.equal(atNext.status, 1);
  assert.deepEqual(atNext.calls.filter((c) => c.startsWith("rerail packs")), ["rerail packs add typescript@next"]);
});

/** A base checkout whose `.rerail/rerail.json` is `manifest`, written as is (a string) or as JSON. */
function baseWith(manifest?: unknown): string {
  const base = mkdtempSync(join(tmpdir(), "install-rerail-base-"));
  mkdirSync(join(base, ".rerail"));
  if (manifest !== undefined) writeFileSync(join(base, ".rerail", "rerail.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return base;
}

const OLD_PIN = JSON.stringify({ dependencies: { "@neralabs/rerail": "0.2.4" } });
const PUBLISHED = JSON.stringify(["0.2.4", "0.2.7", "0.3.0-beta.2", "0.3.0", "0.3.1-canary.3", "0.4.0"]);

test("the base branch's .rerail/rerail.json: a pin inside its core range installs without asking npm", () => {
  for (const manifest of [{ core: ">=0.3.0" }, undefined]) {
    const base = baseWith(manifest);
    try {
      const { status, calls, out } = run({ MODULE_BASE_CHECKOUT: base });
      assert.equal(status, 0, out);
      assert.deepEqual(calls.slice(0, 1), [`npm install --global @neralabs/rerail@${PIN}`]);
      assert.ok(!calls.some((c) => c.startsWith("npm view")));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("the base branch's .rerail/rerail.json: a pin outside its core range installs the newest release npm has inside it", () => {
  for (const [core, want] of [
    [">=0.3.0", "0.4.0"],
    ["^0.3.0", "0.3.0"],
    ["~0.2.5 || 0.3.0-beta.1 - 0.3.0", "0.3.0"],
    [">=0.3.1-canary.1 <0.4.0", "0.3.1-canary.3"],
  ] as const) {
    const base = baseWith({ core, futureField: true });
    try {
      const { status, calls, out } = run({ MODULE_BASE_CHECKOUT: base, FAKE_NPM_VERSIONS: PUBLISHED, ...REMOTE }, OLD_PIN);
      assert.equal(status, 0, out);
      assert.deepEqual(calls.filter((c) => c.startsWith("npm ")), ["npm view @neralabs/rerail versions --json", `npm install --global @neralabs/rerail@${want}`], core);
      assert.ok(calls.filter((c) => c.startsWith("npm-env ")).every((c) => c === "npm-env unset unset"), "npm view never sees sink secrets");
      assert.match(out, /which the pinned 0\.2\.4 is outside/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
  // A prerelease pin inside the core range stays pinned (matching Rerail's includePrerelease check).
  const prePin = JSON.stringify({ dependencies: { "@neralabs/rerail": "0.4.0-beta.1" } });
  const preBase = baseWith({ core: ">=0.3.0" });
  try {
    const { status, calls, out } = run({ MODULE_BASE_CHECKOUT: preBase }, prePin);
    assert.equal(status, 0, out);
    assert.ok(calls.includes("npm install --global @neralabs/rerail@0.4.0-beta.1"), calls.join("\n"));
    assert.ok(!calls.some((c) => c.startsWith("npm view")));
  } finally {
    rmSync(preBase, { recursive: true, force: true });
  }
});

test("the base branch's .rerail/rerail.json: a symlink, a bad shape, or a range npm has nothing in installs nothing", () => {
  const cases: [(base: string) => void, RegExp][] = [
    [(b) => symlinkSync(join(b, "elsewhere.json"), join(b, ".rerail", "rerail.json")), /is a symbolic link/],
    [(b) => (rmSync(join(b, ".rerail"), { recursive: true }), mkdirSync(join(b, "real")), symlinkSync(join(b, "real"), join(b, ".rerail"))), /\.rerail on the base branch is a symbolic link/],
    [(b) => mkdirSync(join(b, ".rerail", "rerail.json")), /not a regular file/],
    [(b) => writeFileSync(join(b, ".rerail", "rerail.json"), `{"core": ">=0.3.0"}${" ".repeat(17 * 1024)}`), /over 16 KiB/],
    [(b) => writeFileSync(join(b, ".rerail", "rerail.json"), "{ core: 1"), /is not JSON/],
  ];
  for (const doc of [[], { core: 3 }, {}, { core: "x".repeat(257) }]) {
    cases.push([(b) => writeFileSync(join(b, ".rerail", "rerail.json"), JSON.stringify(doc)), /must be \{ "core": "<semver range>" \}/]);
  }
  for (const core of ["", " ", "latest", "1.2.3.4", "0.3.0 ||| x"]) {
    cases.push([(b) => writeFileSync(join(b, ".rerail", "rerail.json"), JSON.stringify({ core })), /is not a semver range/]);
  }
  cases.push([(b) => writeFileSync(join(b, ".rerail", "rerail.json"), JSON.stringify({ core: ">=9.0.0" })), /::error::the base branch's \.rerail\/rerail\.json needs Rerail >=9\.0\.0, and npm has no @neralabs\/rerail release in that range/]);
  for (const [make, message] of cases) {
    const base = baseWith();
    try {
      make(base);
      const { status, calls, out } = run({ MODULE_BASE_CHECKOUT: base, FAKE_NPM_VERSIONS: PUBLISHED }, OLD_PIN);
      assert.equal(status, 1, out);
      assert.match(out, message);
      assert.ok(!calls.some((c) => c.startsWith("npm install")), out);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

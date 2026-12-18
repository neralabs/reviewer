import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPT = new URL("../install.sh", import.meta.url).pathname;

/** What the installer resolved for a repository whose file names `canary` and two packs, one following it. */
const RESOLVED = {
  schema: "rerail.resolve/1",
  channel: "canary",
  core: { range: "^0.3.3-0", version: "0.3.3-canary.4", from: "canary" },
  packs: [
    { id: "react", packageName: "@neralabs/rerail-pack-react", version: "0.3.3-canary.2", pinned: false, from: "canary" },
    { id: "pytest", packageName: "@neralabs/rerail-pack-pytest", version: "0.3.1", pinned: false, from: "next" },
    { id: "python", packageName: "@neralabs/rerail-pack-python", version: "0.3.0", pinned: true, from: null },
  ],
  problems: [],
};

/**
 * Runs modules/rerail/install.sh with a fake npx first on PATH. npx logs its arguments. At @canary, and at @latest
 * unless FAKE_LATEST says otherwise, it prints FAKE_REPORT, with `__BIN__` in it replaced by the path of a fake
 * installed rerail (which logs its own), and exits FAKE_EXIT (0). FAKE_LATEST makes @latest answer as a release
 * without the installer does: `unknown` as 0.2.7 (no `config` command), `usage` as 0.3.2 (`config` without `install`).
 */
function run(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "install-rerail-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const log = join(dir, "calls.log");
  const installed = join(dir, "installed", "rerail");
  mkdirSync(join(dir, "installed"));
  const fake = (path: string, name: string, body: string) => {
    writeFileSync(path, `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`);
    chmodSync(path, 0o755);
  };
  fake(installed, "rerail", "");
  fake(
    join(dir, "npx"),
    "npx",
    `if [ "$2" = @neralabs/rerail@latest ]; then
  case "\${FAKE_LATEST:-}" in
    unknown) printf 'rerail: Unknown command: config\\n\\nUsage:\\n  rerail setup\\n' >&2; exit 1 ;;
    usage) printf 'rerail: Usage: rerail config check [--json] [--rules-ref <ref>] [--no-rules] | rerail config migrate\\n' >&2; exit 1 ;;
  esac
fi
printf '%s' "\${FAKE_REPORT//__BIN__/${installed}}"; exit "\${FAKE_EXIT:-0}"`,
  );
  const res = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, MODULE_HOME: home, MODULE_BASE_CHECKOUT: "/base", ...env },
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    // nothing ran
  }
  const link = join(home, "bin", "rerail");
  const linked = existsSync(link) ? readlinkSync(link) : undefined;
  rmSync(dir, { recursive: true, force: true });
  return { status: res.status, out: res.stdout + res.stderr, calls, home, installed, linked };
}

const report = (extra: object = {}) =>
  JSON.stringify({ schema: "rerail.install/1", prefix: "/p", bin: "__BIN__", packsPrefix: "/p/packs", resolve: RESOLVED, problems: [], ...extra });

test("the bootstrap installs what the base branch's file resolves to, the binary is linked, then each pack is added", () => {
  const { status, out, calls, home, installed, linked } = run({ FAKE_REPORT: report(), RERAIL_PACKS: "rerail example/node" });
  assert.equal(status, 0, out);
  assert.deepEqual(calls, [
    `npx --yes @neralabs/rerail@latest config install --repo /base --prefix ${home}/rerail-install --json`,
    "rerail --version",
    "rerail packs add rerail",
    "rerail packs add example/node",
  ]);
  assert.equal(linked, installed);
  // A pack the channel ladder took from a lower tag is logged with that tag.
  assert.match(
    out,
    /channel canary, core 0\.3\.3-canary\.4 \(range \^0\.3\.3-0\), packs @neralabs\/rerail-pack-react@0\.3\.3-canary\.2 \(canary\), @neralabs\/rerail-pack-pytest@0\.3\.1 \(next\), @neralabs\/rerail-pack-python@0\.3\.0\n/,
  );
});

test("while latest has no `config install`, canary's installer runs with the same arguments; a failure of latest's own never falls back", () => {
  for (const latest of ["unknown", "usage"]) {
    const { status, out, calls, home, linked, installed } = run({ FAKE_REPORT: report(), FAKE_LATEST: latest });
    assert.equal(status, 0, out);
    const args = `config install --repo /base --prefix ${home}/rerail-install --json`;
    assert.deepEqual(calls.slice(0, 2), [`npx --yes @neralabs/rerail@latest ${args}`, `npx --yes @neralabs/rerail@canary ${args}`], latest);
    assert.match(out, /@neralabs\/rerail@latest has no `rerail config install`, so canary's runs/);
    assert.equal(linked, installed);
  }
  const problem = { file: ".rerail/rerail.json", message: "next names 0.3.4, which ^0.3.3-0 includes, but no python pack admits it" };
  const failed = run({ FAKE_REPORT: report({ bin: null, problems: [problem] }), FAKE_EXIT: "1" });
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.calls.map((c) => c.split(" ")[2]), ["@neralabs/rerail@latest"]);
  assert.match(failed.out, /no python pack admits it/);
});

test("channel is the installer's default channel, and only latest, next or canary is taken", () => {
  const { status, out, calls, home } = run({ FAKE_REPORT: report(), RERAIL_CHANNEL: "next" });
  assert.equal(status, 0, out);
  assert.equal(calls[0], `npx --yes @neralabs/rerail@latest config install --repo /base --prefix ${home}/rerail-install --channel next --json`);
  for (const channel of ["0.3.3", "beta", "--ignore-scripts=false", "next canary"]) {
    const refused = run({ FAKE_REPORT: report(), RERAIL_CHANNEL: channel });
    assert.equal(refused.status, 1, channel);
    assert.match(refused.out, /channel must be latest, next or canary/);
    assert.deepEqual(refused.calls, [], channel);
  }
});

test("an install that failed, or a report without a binary, installs nothing and names the installer's problems", () => {
  const problem = { file: ".rerail/rerail.json", message: 'core must exclude releases before 0.3.3: write "^0.3.3-0"' };
  for (const [env, message] of [
    [{ FAKE_REPORT: report({ bin: null, problems: [problem] }), FAKE_EXIT: "1" }, /::error::Rerail module: \.rerail\/rerail\.json: core must exclude releases before 0\.3\.3/],
    [{ FAKE_REPORT: report({ bin: null }) }, null],
    [{ FAKE_REPORT: report(), FAKE_EXIT: "1" }, null],
    [{ FAKE_REPORT: "npm error code E404" }, /the installer printed no rerail\.install\/1 report/],
    [{ FAKE_REPORT: report({ bin: "relative/rerail" }) }, /the installer named no executable Rerail/],
  ] as const) {
    const { status, out, calls, linked } = run({ ...env, RERAIL_PACKS: "rerail" });
    assert.equal(status, 1, out);
    if (message) assert.match(out, message);
    assert.equal(linked, undefined);
    assert.deepEqual(calls.filter((c) => c.startsWith("rerail ")), []);
  }
});

test("without the base branch's checkout nothing is installed", () => {
  const { status, out, calls } = run({ FAKE_REPORT: report(), MODULE_BASE_CHECKOUT: "" });
  assert.equal(status, 1);
  assert.match(out, /MODULE_BASE_CHECKOUT: must be a checkout of the base branch/);
  assert.deepEqual(calls, []);
});

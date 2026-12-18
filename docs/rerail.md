# The Rerail module

[Rerail](https://github.com/neralabs/rerail) checks code against a repository's rules: rule documents in
`.rerail/rules/` and rule packs. The `rerail` module ([modules/rerail/](../modules/rerail/)) runs it as one of the
reviewer's [modules](modules.md): deterministic, no model, opt-in. Headless `rerail scan` is an internal-testing
feature of Rerail; its output is the `rerail.scan/1` document described in Rerail's docs. A scan with no session is
refused on some releases unless `RERAIL_EXPERIMENTAL_HEADLESS_SCAN=1`, so the module sets that variable for its scans,
and for nothing else.

## Turning it on

```yaml
    with:
      modules: rerail
      # Optional: the channel for a .rerail/rerail.json that names none (see Which Rerail runs):
      # channel: canary
      # Left empty, the base branch's configuration decides; set, they replace its packs (see Which packs run):
      # rerail_packs: "" # Rerail's own packs by id, e.g. "typescript complexity"
      # rerail_repo_packs: "" # packs in this repository, paths from its root, e.g. packs/team
```

## Which Rerail runs

The base branch's `.rerail/rerail.json` names the channel (`latest`, `next` or `canary`), and everything installs from
it: its `core` range, the channel's exact core version and each of its `packs` at the channel's version
([Rerail's format](https://github.com/neralabs/rerail/blob/main/docs/repository-packs.md)). The channel is the file's
own, then the caller's `channel` input for a file that names none (or a repository without one), then `latest`.
Switching a repository between channels is a one-line change to that file. No input picks a package or a version: an
exact Rerail would bypass the file.

```json
{ "core": "^0.3.3-0", "channel": "canary", "packs": [{ "id": "typescript" }, { "id": "python", "version": "0.3.0" }] }
```

The module installs it with Rerail's own installer ([modules/rerail/install.sh](../modules/rerail/install.sh)):

```sh
npx --yes @neralabs/rerail@latest config install --repo <base checkout> --prefix <module home>/rerail-install \
  [--channel <channel>] --json
```

- The installer resolves the channel to exact versions, as every other Rerail consumer does: the core at the
  channel's version, which must be inside `core`; each pack without a `version` at the channel's version, which must
  admit that core. A package with no version on the channel takes the next tag down (`canary`, then `next`, then
  `latest`). A pack with a `version` stays at it. A version that doesn't fit is a problem, not a reason to look further.
- It installs those versions, prints what it resolved (`rerail.install/1`), and the module logs the channel, the core
  and each pack. The scans run the installed core.
- A file the installer refuses, a range with no release in it, or npm out of reach fails the module, with the
  installer's problems, and the review goes on without it.
- Without `.rerail/rerail.json`, the channel's version runs (`channel`, else `latest`), with the packs
  `.rerail/packs.json` lists, if any.
- The scans get `channel` too (`RERAIL_CHANNEL`), so a pack that follows the channel runs at the version the
  install resolved.

The bootstrap, the `@neralabs/rerail` that runs the installer, only reads the file and installs; it never scans. It is
npm's `latest`. While `latest` has no `rerail config install` (a release before 0.3.3 answers `Unknown command:
config`, or prints `config`'s usage without `install`), the same command runs from `canary` instead, so the bootstrap
moves to `latest` by itself once `latest` has the installer. Any other failure of `latest`'s installer is the
install's result, never a reason to try `canary`. npx and npm run from the module's own folder, so an `.npmrc` in the
change can't choose the registry.

## Which packs run

- **`rerail_packs` and `rerail_repo_packs` both empty:** the scan runs exactly the packs the base branch's
  configuration declares, besides `.rerail/rules/`: published packs at the versions the installer resolved, and `path`
  packs kept in the repository, each in its `folders` when the file gives them. The module passes no `--pack`.
  `--rules-ref` carries the configuration, with the rules and the `path` packs, so a pull request that edits it is
  still judged by the base branch's.
- **Either input set:** an experimental pack scan. The inputs' packs are installed and passed as `--pack <id>`, and
  they **replace** the configuration's packs: none of its packs run, only the named ones and `.rerail/rules/`.

The module's log says which of the two it did.

## What it does

In **diff mode** (a pull request):

1. **The install,** as above, from the base branch's configuration. Each path in `rerail_repo_packs` is resolved
   inside the base branch's checkout and added (`rerail packs add`).
2. **The scan.** It scans the pull request:
   `rerail scan --scope git-diff --base <merge base> --rules-ref <base tip>`, plus `--pack <id>…` for the inputs' packs
   when they decide. With `--rules-ref`, the rules, the configuration and the `path` packs it lists come from the base
   branch, so a pull request can't change the rules it is judged by.
3. **New or existing.** It scans the merge base with the same rules, for the files the pull request touches that the
   base has (`--paths-from`): the ones it changed, deleted or renamed away. It marks each violation **new**, or
   **existing** if the merge base has one with the same fingerprint. The fingerprint is a hash of rule, path and
   matched text, so a violation that only moved lines still matches. The merge base's violations are also counted by
   level, as the result's `baseline`, which the [check workflow](check.md)'s `not-more` rule compares with.
4. **The result.** It writes the module result. Rule modes map to levels: `block` → `error`, `steer` → `warning`,
   `log` → `note`. Rerail's own result goes to `raw/scan.json`, and to `sink.json` as a `scan` record for the results
   sink.

In **repository mode** (a scheduled scan), it scans the branch itself, which is merged code:
`--scope repository --rules-ref <head>`. Every finding is `existing`.

A pack path in `rerail_repo_packs` must be relative to the repository root, without `..`, and lead to a pack on the
base branch. Any of these fails the module, and the review goes on without it:

- an absolute path;
- a `..` step;
- a symlink out of the base checkout;
- a pack that only the pull request has.

## Rule modes and blockers

The rules pass sees only new findings. A new `error` or `warning` (a `block` or `steer` rule) is a blocker, and a
`note` (a `log` rule) is a follow-up at most. Every rule and pack runs in the mode it is set to.

## Cost

One install, then two scans per pull request: the change, then the merge base for the files the change touches. The
install fetches the core and the published packs from npm (npm's cache first), and each scan finds the packs there.
On a repository the size of Rerail, the scans took a few seconds locally.

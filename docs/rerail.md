# The Rerail module

[Rerail](https://github.com/neralabs/rerail) checks code against a repository's rules: rule documents in
`.rerail/rules/` and rule packs. The `rerail` module ([modules/rerail/](../modules/rerail/)) runs it as one of the
reviewer's [modules](modules.md): deterministic, no model, opt-in. Headless `rerail scan` is an internal-testing
feature of Rerail; its output is the `rerail.scan/1` document described in Rerail's docs. From the Rerail release that
makes it experimental ([neralabs/rerail#667](https://github.com/neralabs/rerail/pull/667)) until 0.2.3, a scan with no
session is refused unless `RERAIL_EXPERIMENTAL_HEADLESS_SCAN=1`, so the module sets that variable for its scans, and
for approving the packs `.rerail/packs.json` lists (Rerail reads that file only under it), and for nothing else.

## Turning it on

```yaml
    with:
      modules: rerail
      # Optional: left out, the release the reviewer pins, or the one rerail_pack_tag or .rerail/rerail.json asks for
      # (see below). Or a tarball URL, or remote:<version>.
      # rerail_package: "@neralabs/rerail@<version>"
      # Left empty, the base branch's .rerail/packs.json decides; set, they replace its packs (see Which packs run):
      # rerail_packs: "" # Rerail's own packs by id, e.g. "typescript complexity"
      # rerail_repo_packs: "" # packs in this repository, paths from its root, e.g. packs/team
      # Optional: Rerail and every pack at the version this npm dist-tag points at (see Packs at a dist-tag):
      # rerail_pack_tag: next
```

The module installs Rerail ([modules/rerail/install.sh](../modules/rerail/install.sh)) from the first of these
sources:

1. **The secret `RERAIL_PACKAGE_URL`,** for a URL that must not appear in a public file.
2. **`rerail_package: remote:<version>`,** downloaded from the results sink in the secrets `RESULTS_SINK_URL` and
   `RESULTS_SINK_TOKEN`, at `<RESULTS_SINK_URL>/v1/packages/rerail/<version>.tgz`:
   - with the bearer token, over https only;
   - the sink may redirect to a short-lived storage URL, and curl doesn't send the token on to it;
   - the token reaches the install only, through a header file rather than curl's command line;
   - it is unset before `npm` runs, and before the scan.
3. **`rerail_package`** as an npm spec or tarball URL.
4. **`rerail_pack_tag`,** when `rerail_package` is empty: `@neralabs/rerail@<tag>`, the engine on the same tag as the
   packs ([Packs at a dist-tag](#packs-at-a-dist-tag)).
5. **The base branch's `.rerail/rerail.json`,** when the pinned release is outside the `core` range it names: the
   newest release npm has in that range ([A Rerail range for the repository](#a-rerail-range-for-the-repository)).
6. **The pinned release:** `@neralabs/rerail` at the exact version
   [modules/rerail/pin/package.json](../modules/rerail/pin/package.json) names. It is the release the module is tested
   with: CI installs it the same way, and Dependabot moves the pin, so a new Rerail reaches callers through a reviewer
   release that passed with it.

## A Rerail range for the repository

A repository that needs a newer Rerail than the reviewer's pin says so in `.rerail/rerail.json`, the file Rerail itself
reads for the same purpose:

```json
{
  "core": ">=0.3.0"
}
```

With `rerail_package` and `rerail_pack_tag` empty, the module reads the base branch's file, never the change's. The pin
installs while it is in the range. Outside it, the module asks npm (`npm view @neralabs/rerail versions`, from its own
folder) and installs the newest release in the range, read as npm reads ranges: a prerelease only when the range names
one of the same `major.minor.patch`. The file must be a regular file of at most 16 KiB, not a symlink, holding exactly
`{ "core": "<semver range>" }` of at most 256 characters. A file that isn't, or a range npm has no release in, fails
the module, and the review goes on without it.

## Which packs run

The base branch decides, unless the caller names packs. When the base branch's tip has `.rerail/packs.json`
([Rerail's format](https://github.com/neralabs/rerail/blob/main/docs/headless-scan.md#packs-the-repository-lists)):

- **`rerail_packs` and `rerail_repo_packs` both empty:** the scan runs exactly the packs the file lists, besides
  `.rerail/rules/`: published packs at the exact version the file pins, and `path` packs kept in the repository, each
  in its `folders` when the file gives them. The module passes no `--pack`. `--rules-ref` carries the file, with the
  rules and the `path` packs, so a pull request that edits the file is still judged by the base branch's.
- **Either input set:** an experimental pack scan. The inputs' packs are installed and passed as `--pack <id>`, and
  they **replace** the file's packs: none of the file's packs run, only the named ones and `.rerail/rules/`. This
  needs a Rerail release with [neralabs/rerail#829](https://github.com/neralabs/rerail/pull/829); a Rerail that reads
  the file but predates it refuses `--pack` beside the file, and the module fails, naming that release, rather than
  drop the inputs.

The module's log says which of the two it did.

Without the file, the inputs decide, as they did before the file: each pack in `rerail_packs` and `rerail_repo_packs`
is installed and passed to the scans as `--pack <id>`.

Reading the file needs a Rerail release with [neralabs/rerail#736](https://github.com/neralabs/rerail/pull/736), which
came after 0.1.5. The version can't tell, as a build of Rerail's main still says 0.1.5, so the module asks Rerail with
a probe scan of an empty repository whose file lists no packs:

- a Rerail that reads the file reports the packs it ran (`packs`); an older one has no such field;
- with the inputs set, the probe passes their `--pack`s: a Rerail from before #829 refuses them.

With a Rerail that doesn't read the file, the inputs decide even when the file exists. If they are empty too, only
`.rerail/rules/` runs, and the module logs a notice saying so.

## Packs at a dist-tag

`rerail_pack_tag` runs every pack at the version an npm dist-tag points at, such as `next` or `canary`, instead of the
version named. With `rerail_package` empty, Rerail itself installs at the same tag, so one input moves the engine and
the packs together. This is how a repository that follows Rerail's prereleases, Rerail itself included, runs the
module:

```yaml
    with:
      modules: rerail
      rerail_pack_tag: canary # or next
```

Rerail publishes its engine to `canary` on every merge to its main, and its packs to `next` only. At `canary`, a pack
with no version there runs at `next`, as Rerail itself fetches one.

- **`.rerail/packs.json` decides:** the module rewrites the base branch's file before the scans. Each published pack
  takes the version the tag points at. A `path` pack becomes the package its `package.json` names, at that tag, when
  that name is scoped (`@scope/…`) and the package isn't `"private": true`: only the scope's owner can publish under
  it. Each keeps its `folders` and `config`. A published pack with no version on the tag is left out, with a notice
  naming it, so a public pack never runs from the repository's copy. A `path` pack the repository keeps for itself,
  `"private": true`, with no `package.json` or an unscoped name, stays as listed and runs from the base branch, as it
  does without a tag. npm is asked from the module's own folder, so an `.npmrc` in the change can't choose the
  registry. The rewritten file goes into a commit on top of the base tip, which differs from it in
  `.rerail/packs.json` alone, and both scans take that commit as `--rules-ref`. The rules in `.rerail/rules/` and the
  kept `path` packs are still the base branch's.
- **The inputs decide:** each pack in `rerail_packs` is added at the tag (`rerail packs add <id>@<tag>`).
- **With `rerail_repo_packs`:** refused. Those name packs in the repository, which the tag can't reach.

A pack the tag's version of Rerail can't load fails the scan, as any listed pack that doesn't run does, and the check
says it could not run. That is the point of pairing the two: an engine and a pack on the same tag that don't work
together show up on the next pull request, not after a release.

## What it does

In **diff mode** (a pull request):

1. **Approval, from the base branch only.** A rule or pack that Rerail hasn't reviewed runs in `log` until a person
   approves it. The module approves, through Rerail's normal mechanism and with no special trust inside Rerail, only
   content from `MODULE_BASE_CHECKOUT`, the base branch's tip:
   - with `.rerail/packs.json` and both inputs empty, each `path` pack the file lists (with `rerail_pack_tag`, each
     one the repository keeps for itself) is resolved inside that checkout and approved
     (`rerail rules approve <package name> --repo <base checkout>`); Rerail reads it from `--rules-ref`, so it isn't
     added;
   - otherwise, each path in `rerail_repo_packs` is resolved inside that checkout, added (`rerail packs add`) and
     approved (`rerail rules approve <package name>`);
   - each rule in the base branch's `.rerail/rules/` is approved too (`rerail rules approve <id>`).

   Rerail's own published packs need no approval. Rerail keeps these approvals in a throwaway Rerail home under
   `MODULE_HOME`.

   Rerail 0.2.3 removed approval ([neralabs/rerail#1298](https://github.com/neralabs/rerail/pull/1298)): every rule
   and pack runs in the mode it is set to, and `rerail rules approve` is an unknown action. When the first approval
   is refused that way, the module approves nothing more and scans. `--rules-ref` alone then keeps the pull request's
   rules and packs out of the scan.
2. **The scan.** It scans the pull request:
   `rerail scan --scope git-diff --base <merge base> --rules-ref <base tip>`, plus `--pack <id>…` for the inputs' packs
   when they decide. With `--rules-ref`, the rules, the packs file and the `path` packs it lists come from the base
   branch, so a pull request can't change the rules it is judged by. On a Rerail that approves rules, approvals are
   bound to content, so a pack or rule the pull request adds or edits runs unapproved, in `log`.
3. **New or existing.** It scans the merge base with the same rules, for the files the pull request touches that the
   base has (`--paths-from`): the ones it changed, deleted or renamed away. It marks each violation **new**, or
   **existing** if the merge base has one with the same fingerprint. The fingerprint is a hash of rule, path and
   matched text, so a violation that only moved lines still matches. The merge base's violations are also counted by
   level, as the result's `baseline`, which the [check workflow](check.md)'s `not-more` rule compares with.
4. **The result.** It writes the module result. Rule modes map to levels: `block` → `error`, `steer` → `warning`,
   `log` → `note`. Rerail's own result goes to `raw/scan.json`, and to `sink.json` as a `scan` record for the results
   sink.

In **repository mode** (a scheduled scan), it approves and scans the branch itself, which is merged code:
`--scope repository --rules-ref <head>`. Every finding is `existing`.

A pack path, in `.rerail/packs.json` or in `rerail_repo_packs`, must be relative to the repository root, without
`..`, and lead to a pack on the base branch. Any of these fails the module, and the review goes on without it:

- an absolute path;
- a `..` step;
- a symlink out of the base checkout;
- a pack that only the pull request has.

## Rule modes and blockers

The rules pass sees only new findings. A new `error` or `warning` (a `block` or `steer` rule) is a blocker, and a
`note` (a `log` rule) is a follow-up at most. On a fresh runner, with a Rerail that approves rules (0.2.2 and
earlier):

| Rules | Run at |
| --- | --- |
| The base branch's `.rerail/rules/` | Their own mode, once the module has approved them |
| The base branch's repository packs: `path` packs in `.rerail/packs.json` when the file decides, else `rerail_repo_packs` | Their own mode, once the module has approved them |
| Rerail's own published packs: listed in `.rerail/packs.json` when the file decides, else `rerail_packs` | Their own mode; they need no approval |
| Any other pack, such as a third party's published pack in `.rerail/packs.json` | `log`, so their violations are follow-ups at most |

From Rerail 0.2.3, which has no approval, every rule and pack in the table runs in its own mode, a third party's pack
included.

## Cost

Two scans per pull request: the change, then the merge base for the files the change touches. With `.rerail/packs.json`,
one or two more, of an empty repository, to find out what the installed Rerail does with the file. When the file
decides, each scan fetches its published packs from npm (npm's cache first). With `rerail_pack_tag`, one `npm view` per listed pack before the scans, two for a pack `canary` lacks. With a pin outside `.rerail/rerail.json`'s range, one `npm view` before the install. On a repository the size of Rerail, this
took a few seconds locally.

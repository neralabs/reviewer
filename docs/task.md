# The task workflow

`.github/workflows/task.yml` runs a model task that edits files on one pull request's branch. A repository describes
the task in a task file on its default branch and calls the workflow from a small caller
([templates/task-caller.yml](../templates/task-caller.yml)). Rerail's release prep is the first task: it checks the
open Release pull request's changelogs and docs against the merged pull requests, and pushes its edits to the Release
branch.

A run has two jobs:

- **agent**: holds a read-only `GITHUB_TOKEN` and the model's AWS role. It reads the task file and the pull request,
  runs the task file's plan command, the model and the export command, and hands the result on. Nothing it holds can
  write to the repository.
- **push**: holds a `neralabs-reviewer` token that can write contents and pull requests in the caller repository. It
  runs only Reviewer's own code. It applies the agent job's edits to the branch under the task file's rules, pushes,
  writes the task's status comment on the pull request, and keeps the edits for the next run.

For the review workflow, see [architecture.md](architecture.md). For the threat model, see
[security-model.md](security-model.md#the-task-workflow).

## The task file

Markdown with exactly one fenced block opened with ` ```json reviewer-task `. The workflow reads it from the default
branch only, as the review reads `REVIEW.md`, so a pull request can never change what a task run may do. Unknown
keys are an error, and so is any value the guard or the push job could not check.

Rerail's `.github/release-prep.md`:

````markdown
```json reviewer-task
{
  "skill": "release-prep",
  "target": { "branch": "changeset-release/main", "baseAuthor": "neralabs-ci[bot]" },
  "editablePaths": ["CHANGELOG.md", "packs/*/CHANGELOG.md", "README.md", "packs/*/README.md", "context7.json",
    "docs/**/*.md", "!docs/rule-syntax/lib/**", "skills/**/*.md", "plugins/*/skills/**/*.md", "**/package.json"],
  "packageJsonKeys": {
    "keywords": { "type": "string-list", "maxItems": 20, "itemLength": [1, 50] },
    "repository": { "type": "repository", "repo": "neralabs/rerail" }
  },
  "writable": { "files": ["baseline.md", "status.md"], "folders": ["findings", "edits", "undo", "stale"],
    "subagentFolders": ["findings", "edits"] },
  "commands": {
    "plan": "node scripts/release/prep/plan.mjs",
    "export": "node scripts/release/prep/export.mjs",
    "model": [
      { "run": "scripts/release/prep/apply.mjs", "args": ["file-in:edits,undo", "file-in:undo?"] },
      { "run": "scripts/release/prep/notes-check.mjs", "args": ["sha", "out"] },
      { "run": "scripts/release/core-changelog-check.mjs", "args": ["sha", "work"] }
    ]
  },
  "env": { "full": "RELEASE_PREP_FULL", "entries": "RELEASE_PREP_ENTRIES", "promote": "RELEASE_PREP_PROMOTE" },
  "comment": { "marker": "release-prep", "state": ["through", "stable", "entries-checked", "pr"] },
  "commit": { "subject": "Release prep through {through:10}" }
}
```
````

| Key | Meaning |
|---|---|
| `skill` | The skill the model runs: `.claude/skills/<skill>/` in the caller repository, a lowercase name. |
| `target.branch` | The one branch the push job writes: the head of the open pull request the task works on. |
| `target.baseAuthor` | The login whose commit the branch must start from. The push job writes only onto that author's commit, or onto the app's own commit on top of one (the base rule). |
| `editablePaths` | Globs of the paths a run may change, matched with `path.posix.matchesGlob`. A path is editable when it matches a pattern without `!` and none with `!`; order does not matter. `.git` segments, `..`, absolute paths and backslashes never match. |
| `packageJsonKeys` | The `package.json` keys a run may change, and to what: `string-list` (at most `maxItems` strings, each `itemLength` characters) or `repository` (only `https://github.com/<repo>`, in a form npm reads). Any other key that differs refuses the file. |
| `writable.files`, `writable.folders` | The run folder's files and folders the model may write. |
| `writable.subagentFolders` | The folders the model's subagents may write. |
| `commands.plan`, `commands.export` | `node <path>`, a script in the repository. |
| `commands.model` | The scripts the model may run, as `node <trusted copy>/<run> <args>`. Each argument has a kind: `sha` (40 hex characters), `out` (the run folder), `work` (the work tree), or `file-in:<folder>,...` (a JSON file directly in one of those run-folder folders). A kind ending in `?` is optional. |
| `env` | `inputs_json` key → the variable the commands get it in. Each name starts with the skill's name in capitals and an underscore (`RELEASE_PREP_`), and may not be a runner, Git, Node, AWS or shell variable. |
| `comment.marker` | The comment's marker: its header is `<!-- <marker> -->`. |
| `comment.state` | The state names the comment records as markers. `digest` and `run` are Reviewer's own. |
| `commit.subject` | The push commit's subject. `{name}` is a state value, `{name:10}` its first 10 characters. |

## Contract between `task.yml` and the caller's commands

**Environment** given to the plan command, the model commands and the export command (absolute paths), except
`GH_TOKEN` and `GH_REPO`, which reach the plan and export commands only:

| Variable | Value |
|---|---|
| `TASK_TRUSTED` | The trusted copy: a detached worktree of the run commit, which must be on the default branch. |
| `TASK_WORK` | The work tree, at `TASK_HEAD` when the plan command starts. |
| `TASK_OUT` | The run folder. The plan command creates `$TASK_OUT/stable` and anything else it needs. |
| `TASK_PREVIOUS` | A folder holding the previous run's kept `edits.json` and `status.md`, or `""` when none was found. |
| `TASK_EXPORT` | A folder outside `TASK_OUT` that the model cannot write. It exists before the plan command runs. The plan command may leave files here for the export command; Reviewer reads only the four files named below. |
| `TASK_PULL` | The open pull request whose head is `target.branch`. |
| `TASK_HEAD` | That pull request's head sha, as the agent job read it. |
| `TASK_CONFIG` | The task file as the agent job read it. The guard reads its rules from here. |
| `GH_TOKEN`, `GH_REPO` | The plan and export commands only: the job's read-only `GITHUB_TOKEN` and the caller repository. The model's process holds no GitHub token. |
| each `env` value of the task file | The matching key of `inputs_json` as a string, `""` when absent. |

**Setup:** `npm ci --ignore-scripts` runs in `TASK_TRUSTED` when it holds a `package-lock.json`, before the plan
command. No other setup runs.

**Working directory:** the plan and export commands start in `TASK_WORK`. Model commands get every path as an
argument or a `TASK_*` variable and never rely on their working directory.

**Plan command:** runs with `cwd = TASK_WORK`, and writes `$TASK_OUT/task.json`:

```json
{ "run": "model", "note": "", "state": { "through": "<sha>", "stable": "0.2.3", "entries-checked": "<sha>", "pr": "1099" }, "maxTurns": 200 }
```

- `run`: one of
  - `"model"`: run the model, then export;
  - `"apply"`: export without the model;
  - `"none"`: no model and no export. The push job writes only the comment, and only when `note` is not empty. That
    comment holds the note in place of the status text, the plan's `state` as markers, and the existing comment's
    digest marker unchanged. Nothing is pushed or kept, so the next run still finds the previous `task-kept`.
- `note`: one line of Markdown, at most 500 characters.
- `state`: the markers to record. Every key must be listed in the task file's `comment.state`.
- `maxTurns`: optional, an integer from 1 to the `max_turns` input.

`task.yml` turns `task.json` into step outputs before the model starts, so the model cannot change it.

**Export command:** runs when `run` is `model` or `apply`, with `cwd = TASK_WORK`, and writes four files to
`$TASK_EXPORT`:

- `push.json`: the push set, `{ "base": "<sha>", "files": [ { "path", "content" } | { "path", "delete": true } ] }`.
  - `base` is the commit the export resolved the edits against.
  - Each entry is a file's whole new content, or its removal.
  - At most 200 entries, each `content` at most 5 MiB.
  - When `base` is not the base commit the push job finds by the base rule, the push job treats the branch as moved.
- `kept.json`: the kept set, any JSON array. Reviewer stores it as `edits.json` without reading it.
- `status.md`: the status text, Markdown.
- `result.json`: `{ "state": { ... }, "notes": ["<line>", ...] }`.
  - Its `state` replaces the plan's `state` key by key.
  - `notes` are lines the comment shows for this run only.

**State values:** each must match `^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$`. `""` removes the marker. Any other value stops
the push job before it writes anything.

**Markers** in the comment, one per line:

- the header `<!-- <comment.marker> -->` comes first;
- `<!-- <comment.marker>-<name>: <value> -->` for each state name;
- Reviewer adds two of its own:
  - `<comment.marker>-digest` is the digest of the kept set and status;
  - `<comment.marker>-run` is the `github.run_id` of the run that wrote the comment.

**Comment:** the newest comment on `TASK_PULL` by the app's bot whose first line is the header. The body, in order:

1. the header;
2. `status.md`;
3. the `note` (for `run: none`) or the `notes`;
4. a `### Push` section, when the push refused an edit or did not push;
5. the markers.

The body is cut to fit GitHub's limit: the push lines at 12,000 characters, the notes at 8,000, and the status to the
rest. The header and markers are never cut.

**Digest:** `sha256` hex of the canonical JSON of `{ "edits": <kept.json value>, "status": <status.md text> }`.
Canonical JSON: object keys sorted, recursively; `undefined` keys dropped; no whitespace; strings as `JSON.stringify`
writes them.

**Artifacts:**

- `task-agent`: from the agent job to the push job. It holds `push.json`, `kept.json` and `status.md`; `result.json`
  goes as a job output.
- `task-kept`: from the push job to the next run, kept 90 days. It holds `edits.json` (the kept set) and `status.md`.
- The next run's agent job takes `task-kept` from the newest successful run of the same caller workflow on the
  default branch that still has an unexpired one.
- `task-transcript`: the model's session, redacted, as for a review.

## The agent job

1. Checks out the caller at the run commit as `work/`, and refuses a run commit that is not on the default branch.
2. `task-start` reads the task file from that checkout, finds the open pull request whose head is `target.branch`,
   and the previous run's `task-kept`. It checks `inputs_json` against the task file's `env` (one line each, at most
   1000 characters) and sets the pairs for the later steps.
3. Makes the trusted copy, runs the setup, and checks the pull request's head out as the work tree.
4. Runs the plan command, and turns `task.json` into step outputs.
5. Installs Claude Code, and proves that the session it starts loads nothing from the work tree (below).
6. Assumes the model's role through GitHub's OIDC provider, and runs the model: `/task:<skill> <run folder>`.
7. Redacts and uploads the session, runs the export command, checks `result.json`, and uploads `task-agent`.

### The model run

`scripts/run-task.sh` runs Claude Code from the work tree with:

- **no project settings:** `--setting-sources user`. Claude Code loads no settings, `CLAUDE.md`, skills, commands or
  agents from the work tree or any added directory. The task's skill comes from the trusted copy as a plugin named
  `task`, and its agents through `--agents`.
- **the task's tools only:** `Read,Grep,Glob,Write,Edit,Agent,SendMessage,Bash`, `--permission-mode dontAsk` with
  allow rules built from the task file, `WebFetch` and `WebSearch` denied, and `--strict-mcp-config`.
- **the tool guard** (`cli.ts task-guard`) as a `PreToolUse` hook on every call, the subagents' included, with
  `"onFailure": "block"`, so a guard that fails or times out blocks the call (Claude Code 2.1.295 or later). The
  guard lets Bash run only the task file's model commands from the trusted copy, each argument of its declared kind;
  lets the file tools read only the work tree and the run folder; and lets them write only `writable`'s files and
  folders (`subagentFolders` for a subagent).
- **no built-in plugins:** the flag settings turn off the plugins Claude Code ships, `cc-plugin-agents-md` and
  `cc-plugin-plugin-authoring`. Claude Code 2.1.295 and later load them even with no project source, and the probe
  below stops a run that loads any plugin but `task`, so one added in a later release stops the run until it is
  turned off here too.
- **no OIDC request variables:** they are dropped before Claude Code starts, so no command the model runs can
  request the job's token again.

Before the job assumes the role, `run-task.sh probe` starts the same command offline, with a made-up key and an
endpoint nothing listens on, and two canaries, each a project `.claude/` (a skill, an agent, a command, settings with
a hook) and a `CLAUDE.md`: one is the probe's working directory, as the work tree is the run's, and one is an added
directory, as the run folder is. The probe never starts in the work tree, so nothing of the work tree's loads even if
the flags failed to exclude it. The run stops unless the session lists `task:<skill>` and every trusted agent, nothing
of either canary's, and no other plugin, and unless the flag settings' hook ran and neither canary's did. Every run so
proves, on the Claude Code it installed, that a project `.claude/` in the working directory or an added one loads
nothing.

## The push job

`task-push` reads the task file and the pull request again itself, from GitHub:

- **Nothing to do:** `run: none` with an empty note writes nothing.
- **Another pull request:** if the open pull request for `target.branch` is not the one the agent job read, nothing is
  written or kept.
- **An older run:** if the comment's `-run` marker is greater than this run's id, nothing is written or kept, so a
  re-run of an old run never rolls the comment back.
- **A moved branch:** if the head is not the one the agent job read, or `push.json`'s `base` is not the base commit,
  the push job pushes nothing, keeps the kept set and writes the comment with this run's state and digest, the pair
  that belongs to the kept set. The next run starts from them.
- **A foreign head:** if the head is neither the base author's commit nor the app's own commit on one, the push job
  pushes nothing and says so in the comment.
- **Otherwise** it checks every entry against `editablePaths`, `packageJsonKeys` and the base commit's tree (regular
  files only, mode `100644`; no file where the base has a folder; no removal of a path the base lacks). A refused
  entry is left out and listed under `### Push`. It commits the rest onto the base commit as the app's bot, with
  `commit.subject`, and pushes with a lease on the head it read. A lease that fails counts as a moved branch. The
  commit goes on even when the set changes nothing, with the base's own tree: it records that the task ran on that
  base, so the branch never ends on a bare base commit. Only a head that is already the app's commit on the base with
  the same tree is left as it is (`unchanged`).

It keeps the kept set before it writes the comment, so a failed comment never loses the edits.

## Calling it

Start from [templates/task-caller.yml](../templates/task-caller.yml).

### Inputs

| Input | Required | Default | Meaning |
|---|---|---|---|
| `task_file` | yes | | Path of the task file, read from the default branch, e.g. `.github/release-prep.md`. |
| `app_client_id` | yes | | Client ID of the GitHub App the push job writes as. |
| `model` | yes | | A pinned model id or Bedrock inference profile. |
| `aws_role_arn` | yes | | The IAM role the agent job assumes through GitHub's OIDC provider to invoke the model. |
| `environment` | yes | | The GitHub environment both jobs run in. The role's trust policy names it. |
| `reviewer_ref` | yes | | Ref of Reviewer to run: the same tag or sha as the `@ref` in `uses:` ([versioning.md](versioning.md)). Required, unlike `review.yml`'s, because the push job runs Reviewer's code at it with a token that writes. |
| `provider` | no | `bedrock` | Only `bedrock` in this version: the task has no stored model key. |
| `aws_region` | no | `us-east-1` | Region of the Bedrock model. |
| `max_budget_usd` | no | `"20"` | The model run's spending cap. |
| `max_turns` | no | `800` | The model run's turn cap. `task.json`'s `maxTurns` may lower it. |
| `claude_code_version` | no | pinned in `task.yml` | Claude Code release, 2.1.295 or later. |
| `inputs_json` | no | `{}` | A JSON object of the caller's inputs. Each key the task file's `env` names reaches the commands as that variable. |

Secret: `REVIEWER_APP_PRIVATE_KEY` only, passed by name. The workflow takes no model key.

### The caller's duties

- **Concurrency.** One run at a time per task, never cancelled: set a workflow-level `concurrency` group with
  `cancel-in-progress: false`. GitHub keeps one pending run per group, and a newer pending run cancels the older
  one. For an incremental run that costs nothing, since the next run covers it. A queued `full=true` dispatch can be
  replaced by a later trigger: dispatch it again.
- **Trigger filters.** Start runs only when there is work, for example a `workflow_run` of the workflow that updates
  the pull request, on the default branch.
- **Permissions.** `contents: read`, `pull-requests: read`, `actions: read` and `id-token: write`.
- **The AWS role.** A role whose trust policy accepts GitHub's OIDC tokens for the caller repository in `environment`,
  allowed only to invoke the model ([configuration.md](configuration.md#amazon-bedrock)). The agent job asks for a
  three-hour session, as long as the job may run, so set the role's maximum session duration to three hours or more
  (IAM's default is one): with less, the job fails when it assumes the role.
- **A ruleset.** The app needs **Contents** read and write for the push job, so its key can mint a token that pushes
  to any repository it is installed on. In every such repository, add a ruleset that lets the app push only to
  `target.branch`, with force push allowed there: a run commits onto the base commit, which replaces the app's
  previous commit.
- **Pin a release.** Pin `uses:` and `reviewer_ref` to the same tag or commit sha.

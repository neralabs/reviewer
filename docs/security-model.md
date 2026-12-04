# Security model

The reviewer reads code that anyone who can open a pull request controls, and it posts reviews whose approvals can count toward a repository's required reviews. This document states what it protects, what it assumes, and how each part is defended. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What is protected

- **Write access to the target repository.** The app token can post reviews and comments, approve, and request reviewers. An approval can satisfy a required-review rule when the app has the **Contents** read and write permission; GitHub doesn't count it otherwise.
- **The model credential.** A Claude API key, an AWS role assumed through GitHub's OIDC provider, or an Amazon Bedrock API key (only for runs Dependabot started). Each spends money.
- **The app's private key.** It can mint tokens for every repository the app is installed on, with any permission the app holds. With **Contents** read and write, which the task workflow's push job needs, that includes a token that can push code; a ruleset limits where ([The task workflow](#the-task-workflow)).
- **Other secrets of the calling repository.** The reviewer must not see them.

## Assumptions

- Everything in a pull request is untrusted: code, file names, symlinks, the description, commit messages, comments and review replies. So is everything the model produces, since the PR can steer it.
- The base branch of the target repository is trusted. Its caller workflow, `REVIEW.md` and `CODEOWNERS` define how the PR is judged.
- The reviewer source at the ref the caller pins is trusted. Whoever can change it controls what runs with the caller's secrets.
- People with write access to the target repository are trusted to trigger reviews.

## Untrusted PR content

The PR is checked out as data and never executed: no install, build, test or script from the PR runs. CI has already run those, and the bundle carries its results.

The model reads the PR, so the model is treated as compromised by it. It runs with:

- **no shell and no network tools.** Claude Code's `--restricted` mode removes Bash and other code-running tools and WebFetch, and confines file tools to the working directory; `--disallowedTools` also removes edits and web search; `--strict-mcp-config` loads no MCP servers; `dontAsk` denies anything not pre-approved;
- **no GitHub token.** `prepare` fetches everything the model needs before it starts. The only secret in the process is the model credential. The job may request an OIDC token for the model's role, but the variables that let a process request one are dropped before Claude Code starts;
- **no output channel but `findings.json`.** It can't post, push or comment.

See [architecture.md](architecture.md#claude-code-invocation) for the exact invocation.

## Scrubbed configuration files and symlinks

A PR could add files that Claude Code loads as configuration or instructions. `prepare` deletes `.claude/`, `.mcp.json`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `AGENTS.override.md` at any depth in both the PR tree and the merge-base tree. `--restricted` also ignores settings files, so a PR's `.claude/settings.json` can't add hooks or environment variables.

A PR could add a symlink such as `x -> /proc/self/environ` to point the model's file tools at the review job's environment, which holds the model credential. `prepare` deletes every symlink in both trees without following it. Claude Code also refuses to read through a link that leaves the working directory; the deletion doesn't rely on that. The diff still shows each link's target as text.

## Base-branch REVIEW.md and CODEOWNERS

The repository's `REVIEW.md`, `CLAUDE.md`, `AGENTS.md` and `CODEOWNERS`, and the settings block in `REVIEW.md` (high-risk paths, generated paths, large-PR threshold), are read from the base branch, never from the PR. A PR can't lower the bar it is judged by, hide its own files as generated, or change who gets escalations. The poster re-reads `REVIEW.md` and `CODEOWNERS` from GitHub itself rather than trusting the review job's copy.

Changes to `.github/`, `REVIEW.md` and `CODEOWNERS` are always high-risk, so the bot never approves them. The one exception is a dependency bot's PR that passes the guards below. Even then, `REVIEW.md`, `CODEOWNERS`, `.github/dependabot.yml` and a bump of the reviewer itself never pass.

## Dependency PRs

A repository can list dependency bots in `REVIEW.md` `dependencyUpdates` (base branch only). Their PRs are reviewed when CI finishes, without anyone asking, and they can be approved even though they touch manifests, lock files and workflows. That approval counts toward branch protection, so it rests on checks the PR's content can't steer:

- **Who wrote every commit.** Every commit's GitHub author is a listed bot, and its committer is that bot or GitHub's `web-flow` with a verified signature. A person who pushes to a Dependabot branch turns the exemption off for that PR. GitHub links a commit author only from the identity behind the push: a bot can't set it by choosing an email address, and an unlinked author fails the check.
- **What changed.** The PR may change only lock files, `pinFiles`, and manifests and workflows whose diff is version strings and SHAs alone. A dependency bot that has been compromised, or a Dependabot PR someone edited, can't add an install script, a dependency, a workflow step or a reviewer bump and still be approved.
- **Everything else still holds:** approvals on, no blockers, CI green at the head, not a fork, head unchanged since the review, a full review, and no `needsRun` findings except ones that restate a declared CI gap.
- **The verdict stays with the poster.** The model never decides that a PR is a dependency PR or that the guards hold. Release notes, changelogs and the PR description are written by whoever controls the dependency, and the model treats them as data.

What the guards can't see is the dependency's own code. A malicious release that keeps its version-bump shape passes them. The review looks at the lock files for new install scripts, packages from other registries, new transitive packages and changed publishers. CI builds and tests the release, and the caller decides whether to auto-merge. Planned follow-up: deterministic lock-file checks (a package newly marked `hasInstallScript`, a `resolved` or `source` URL outside the default registry) as further guards.

Secrets: GitHub gives a run started by Dependabot only Dependabot secrets. Its docs say so for `pull_request`, `push` and the review events, and say nothing about a `workflow_run` started by a Dependabot run. Store the reviewer's secrets (the app key and the model key) as Dependabot secrets too, under the same names. The gate logs the run's actor and triggering actor, so a missing secret can be traced.

Such a run gets no OIDC role either, so with `bedrock` it uses `REVIEWER_BEDROCK_API_KEY`. The workflow chooses the key by the run's actor (`dependabot[bot]`) alone, never by which secret happens to be set, and passes the key only on those runs. Any other run assumes the role, and fails with a message when `aws_role_arn` is empty.

## Modules and the rules pass

- **No bias:** module output never reaches the review's first pass, not in its prompt, bundle or earlier findings.
  The rules pass is a separate job that reads only the review's findings and the modules' new findings.
- **The rules pass is read-only:** it has `Read` alone, over its two input files, and no shell. Module messages come
  from rule files in the repository, so they are data to it, not instructions.
- **The merge is deterministic:** location, check and level cap come from the module's result, never from the
  model, and the review's own findings are never changed or dropped ([architecture.md](architecture.md#modules-and-the-rules-pass)).
- **Configuration from the base branch only:** a module gets a checkout of the base branch's tip and takes its
  configuration only from there. The Rerail module scans with the rules and packs of the base branch's tip
  (`--rules-ref`), and, on a Rerail that approves rules (0.2.2 and earlier), approves rules and repository packs from
  that checkout alone, through Rerail's normal approval. Pack paths resolve inside that checkout, and a path or
  symlink leading out of it fails the module ([rerail.md](rerail.md)).
- **No keys:** modules run in a job with a read-only token (not persisted) and their own inputs; for Rerail, a
  package URL, and the results sink's token only during its install, unset before `npm` runs. They read the pull
  request's files and never run them.
- **Every result is checked:** paths, ids and fingerprints must be plain, and a result that breaks the contract counts
  as failed as a whole.
- **The results sink** gets only the modules' records, from a job holding only its URL and token.

## The check workflow

`check.yml` ([check.md](check.md)) runs the modules on every pull request without anyone asking, fork pull requests
included, and posts each result as a check that a ruleset can require.

- **Nothing from the pull request runs.** The modules read its files as data and take their rules from the base
  branch, as in a review (above). No model is involved, so no model output reaches the check.
- **The job that reads the pull request holds no app key.** The `scan` job has a read-only token and the modules'
  own inputs. The `check` job holds an app token that can write checks and nothing else. It reads only the modules'
  results, re-checked against the module contract, and runs the reviewer source as the scan job uploaded it before
  the pull request was checked out.
- **The rule comes from the base branch.** The workflow handles `pull_request_target` only and fails on any other
  event, so a pull request can't run its own copy of the caller with a weaker rule.
- **A check is for one base branch, and says so in its name** (`rerail (main)`). A check run belongs to a commit,
  and the same commit can be the head of a second pull request into a branch with older rules or a weaker `rule`,
  or of one that is later moved to `main`. With the module's id alone as the name, a pass against that branch would
  satisfy `main`'s required check. The base comes from the event, written down before the pull request is checked
  out. The module's own base lookup uses the full ref `refs/remotes/origin/<base>`, which a tag pushed as
  `origin/<base>` can't stand in for.
- **What is posted:** counts, check ids as code, and each finding's message as plain annotation text with
  credentials redacted. A module's error is shown as code.
- **Require the check from the app.** A workflow's own `GITHUB_TOKEN` can create a check with any name, so a ruleset
  that requires `rerail (main)` from any source could be satisfied by a pull request's own workflow. Set the app as
  the required check's source.
- **Limit:** the check reports what the module found. A scanner that a crafted file could make miss a finding would
  let that finding through, as with any scanner.

## The task workflow

The task workflow ([task.md](task.md)) runs a model that writes files and runs commands, on a pull request's branch, and pushes the result. It is split so that the job that runs the model holds nothing that can write, and the job that can write runs nothing the model or the pull request wrote:

- **What the task may do comes from the default branch.** The task file, the skill, the agents and the commands are read from the run commit, which must be on the default branch; the push job reads the task file again from the default branch through the API. A pull request can't change any of them.
- **The agent job holds no write token.** It has a read-only `GITHUB_TOKEN` and the model's AWS role. The model runs with no project settings (`--setting-sources user`: nothing from the work tree's `.claude/` loads, which a probe proves on every run before the role is assumed), no MCP, `dontAsk` with allow rules from the task file, and the tool guard before every tool call, its subagents' included. The guard lets Bash run only the task file's model commands, from the trusted copy, each argument of its declared kind, so the model has a shell only through scripts the default branch wrote. File tools read only the work tree and the run folder and write only the task file's `writable` files. A guard that fails or times out blocks the call. The OIDC request variables are dropped before Claude Code starts.
- **The model's role stays in its process.** A model command could reach the role's credentials. The task file's commands come from the default branch and are reviewed like code; keep them to what the task needs, and scope the role to invoking the model.
- **The push job runs only Reviewer's code**, checked out at `reviewer_ref`. It treats everything the agent job hands on as data: it reads the pull request and the task file again itself, checks every path against `editablePaths`, `packageJsonKeys` and the base commit's tree (regular files only, nothing through a link), and commits onto the base author's commit only. Git runs with no global or system config, hooks or fsmonitor, and its token reaches git through the environment, never the command line. Every status and note it shows is sanitised and redacted like a review's.
- **The push token is scoped.** It is minted for the calling repository only, with `contents: write` and `pull-requests: write`. Because the app has **Contents** write, its key can mint such a token for any repository it is installed on. Add a ruleset to each one that lets the app push only to the task's branch.
- **No model key is stored for it.** The task workflow runs only on Bedrock, through the role.

## Output sanitisation and redaction

The poster validates `findings.json` against the schema, then passes every model string it posts through one sanitiser: the summary, findings, earlier findings' evidence (including the "Marked moot" thread reply), the escalation and risk reasons, and suggested `REVIEW.md` lines. It:

- neutralises `@` mentions, so only the poster's own escalation pings anyone;
- escapes images, since GitHub would fetch their URLs;
- escapes every `<` and every backtick outside code, so there is no raw HTML and no backtick can re-pair GitHub's code spans to expose text taken for code;
- escapes HTML comments, so nothing can forge the hidden state marker;
- accepts a fence only when GitHub is sure to read it as one, and otherwise escapes it like prose;
- shows a finding's `path`, or an escalation path, only if it is a changed file or made of ordinary path characters (`[\w.@/+-]`), else as `(invalid path)`, and puts paths in code spans sized to hold any backtick;
- redacts anything shaped like a credential: Anthropic and GitHub tokens, private keys, Bedrock API keys, AWS access key IDs, secret access keys and session tokens.

The verdict is not model output. The poster derives it from the findings and fixed rules ([architecture.md](architecture.md#verdict-and-approval-policy)), and it re-reads PR state and CI from GitHub, so a stale or forged claim in `findings.json` can't earn an approval.

## Transcript visibility

The review job uploads the Claude Code session as the `reviewer-transcript` artifact for 14 days. It contains the reviewed code and the model's reasoning, so it is as visible as the repository's Actions artifacts: for a public repository, public. GitHub masks registered secrets in step logs but not in artifacts, so a separate step redacts credentials in the transcript before upload, also when the review fails or times out. If redaction fails, the transcript is not uploaded. See [privacy.md](privacy.md) for what is sent to the model provider and kept.

## Fork handling

- Team requests on fork PRs are ignored.
- Replies in finding threads on fork PRs are ignored: GitHub gives `pull_request_review_comment` runs from forks no secrets. A top-level `rereview` comment works instead.
- A top-level comment command from someone with write access reviews a fork PR. The model reads the fork's code but never runs it.
- Fork PRs are never approved.
- The check workflow checks fork PRs like any other: it reads their files as data, with the base branch's rules.

## pull_request_target only

PR events are accepted only as `pull_request_target` (and `workflow_run`, below), which runs the caller workflow from the base branch. On `pull_request`, GitHub runs the PR's own copy of the caller, so a PR could rewrite its reviewer configuration (turn approvals on, point at another reviewer ref) and approve itself. The gate ignores `pull_request`, and the check workflow fails on it. `pull_request_target` is safe here only because nothing from the PR is executed; keep it that way in any change to the workflow. `workflow_run` likewise runs the caller from the default branch. The gate takes only the run's PR number and head SHA from it, re-reads the PR from the API, and reviews only a listed dependency bot's PR.

## Per-job scoped app tokens

The workflows set `permissions: {}` at the top and grant each job only what it needs. The gate and review jobs use the read-only `GITHUB_TOKEN`; the review and rules pass add `id-token: write` to assume the model's role. Jobs that write mint their own short-lived app token, scoped to the calling repository: `pull-requests: write`, `contents: read`, and `members: read` where the job changes team review requests. The check workflow's `check` job mints one with `checks: write` alone. The one token that can push code is the task workflow's push job's, `contents: write` and `pull-requests: write`, for the calling repository only, in a job that runs only Reviewer's code. The model credential reaches only the Claude Code step, and only the chosen provider's does.

Give the app no permission beyond those listed in the [quickstart](../README.md#quickstart), and scope the model's role or key to invoking the configured model only. [infra/bedrock.yml](../infra/bedrock.yml) shows this for Bedrock.

## Explicit secrets, not inherit

The caller passes each secret by name. `secrets: inherit` would hand the reviewer every secret the calling repository can see, including unrelated deploy or release keys, so a compromise of the reviewer source would expose all of them.

## Pin a release tag

A caller runs whatever the reviewer ref it names contains, with its secrets. Pin `uses:` and `reviewer_ref` to a release tag (or a commit SHA), not a branch, and keep them equal: the reusable workflow can't see its own ref, so `reviewer_ref` tells it which source to load. See [versioning.md](versioning.md).

## Accepted risk: approvals survive pushes

The bot's approval stays through later pushes, like a human approval in a repository that doesn't dismiss stale approvals. An approval can therefore stand on code the bot never saw. The approval is recorded on the commit it reviewed, and the summary names it. Callers that need otherwise should require approval of the most recent push in their branch protection or ruleset, or dismiss stale approvals on push. A caller that auto-merges approved dependency PRs should merge only the reviewed commit (`gh pr merge --auto --match-head-commit <sha>`).

## Other limits

- Generated paths are only sampled. Hand-written code placed under a `generatedPaths` entry is seen only if the sample or the listing gives it away. `generatedPaths` comes from the base branch.
- The reviewer can be wrong. It is one reviewer, not a replacement for code owners on high-risk changes, which it never approves.

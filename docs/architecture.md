# Architecture

The reviewer is a reusable GitHub Actions workflow, `.github/workflows/review.yml`. A target repository calls it from a small caller workflow (`templates/caller.yml`). Each run reviews one pull request, or answers one command, and exits. It keeps no state outside GitHub: what it needs from earlier reviews is read back from its own review comments.

For the threat model behind these choices, see [security-model.md](security-model.md). For inputs and settings, see [configuration.md](configuration.md). The task workflow, `.github/workflows/task.yml`, which runs a model task that edits a pull request's branch, is described in [task.md](task.md).

## Activation

The workflow runs on four events and ignores every other one.

- **Team review request.** Requesting the reviewer team fires `pull_request_target` with action `review_requested` and `requested_team.slug` equal to `team_slug`. The bot reviews once. After every review it removes the team request, so requesting the team again asks for another review: GitHub only clears a team request when a team member reviews, and the team has none. Removing the request does nothing. The bot never requests the team itself and ignores any bot's team request.
- **Top-level comment** (`issue_comment` on a PR) holding a command for the app handle or the team.
- **Reply in one of the bot's finding threads** (`pull_request_review_comment`).
- **CI finished on a dependency PR** (`workflow_run`, opt-in). With `dependencyUpdates` in `REVIEW.md` and a `workflow_run` trigger on the repository's CI workflow in the caller, the bot reviews a listed dependency bot's PR without anyone asking: once per head, when the run succeeded, the run's commit is still the head, and every check at the head is done and green. Every other PR, and every other bot, still waits for a person. Like `pull_request_target`, `workflow_run` runs the caller from the default branch. Dependabot pushes its PR before CI, and a workflow such as Rerail's pin sync may push again, so reviewing when CI finishes is the first point at which an approval is possible.

Rules the gate applies:

- Only users with write access to the repository can trigger a run (`GET /repos/{owner}/{repo}/collaborators/{user}/permission`).
- The bot never acts on comments by itself or any other bot. The only bot-sent event it acts on is `workflow_run` for a listed dependency bot's PR.
- Quoted lines and fenced code in a comment are ignored, so quoting a command doesn't fire it again.
- In a finding-thread reply, text after the handle that isn't a command is feedback on that finding. Elsewhere an unknown command gets the help text.
- Commands addressed to the team (`@<org>/<team_slug> review`) count like commands to the app, because people use the team as the bot's name. Any other mention of the team is ignored, with no help reply. `re review` is accepted like `rereview`.
- Draft PRs are reviewed only on an explicit request.
- Pushes do nothing. The workflow's prefilter drops them before any runner starts.
- PR events count only as `pull_request_target`. See [security-model.md](security-model.md#pull_request_target-only).

Concurrency is per job, not per workflow, so an ordinary comment never cancels a review. The review and post jobs share the group `reviewer-<repo>-<pr>` with `cancel-in-progress: true`: a newer request supersedes a running one, and `stop` joins the group to cancel it.

## Jobs

| Job | Credentials | What it does |
|---|---|---|
| gate | `GITHUB_TOKEN` (`pull-requests: read`) | Checks out the reviewer source at `reviewer_ref`, parses the event, checks the trigger and the sender's permission. Outputs a mode: `review`, `rereview`, `help`, `stop`, `scan` (a `schedule` or `workflow_dispatch` from the caller, with modules) or `skip`. Hands the source and its decision to later jobs as an artifact. |
| review | `GITHUB_TOKEN` (read: contents, pull requests, checks, statuses, actions) for `prepare`; the chosen provider's credential in the Claude Code step only: on Bedrock, the role assumed through OIDC (`id-token: write`), or the key on a run Dependabot started | Checks out the PR head as data; `prepare` builds the context bundle; runs Claude Code with the review skill; uploads `findings.json`, the run manifest and the redacted session transcript. |
| modules | `GITHUB_TOKEN` (`contents: read`) for the checkout; each module's own inputs | Only with `modules`. Runs the [modules](modules.md), in parallel with review: in diff mode on a pull request, in repository mode in a scan. Never fails the review: a module's failure is recorded in its result. |
| rules-pass | as review, with its own budget (`rules_pass_budget_usd`) | Only when the modules found something new. A second, smaller model step that reads only the review's findings and the modules' new findings, and recommends what to add, what overlaps, and what is a false positive. |
| send | `RESULTS_SINK_URL` and `RESULTS_SINK_TOKEN` only | Only with `send_results`. Posts the modules' results to the caller's results sink. |
| post | `GITHUB_TOKEN` (read); an app token for the calling repository with `pull-requests: write`, `contents: read`, `members: read` | Validates `findings.json` against the schema, merges the rules pass's recommendations (below), re-reads PR state, CI, `REVIEW.md` and `CODEOWNERS` from GitHub, applies the verdict policy, posts the review, resolves fixed threads, removes the team request, requests code owners. |
| respond | as post | Answers `help` and `stop`. |
| report-failure | an app token with `pull-requests: write`, `contents: read` | Comments on the PR with a link to the run when review, post or respond fails. |

The review job and the post job are separate so that the job reading untrusted content holds no credential that can write. The model's process holds no GitHub token at all; `prepare` fetches everything it needs first.

## Modules and the rules pass

Modules ([modules.md](modules.md)) are deterministic checks, such as a repository's [Rerail](rerail.md) rules. They
must not bias the review, so the review runs in two passes:

1. **The review (first pass)** is the thorough review described here. It runs in parallel with the modules and never
   sees their output: not in its prompt, its bundle or its earlier findings.
2. **The rules pass (second pass)** runs after both. It is a smaller model step with its own budget. It reads only the
   review's findings and the modules' *new* findings, and returns one recommendation per module finding:
   - `add`: the review missed it;
   - `overlap`: a review finding already covers it;
   - `dismiss`: a false positive.

The poster merges the two. The model doesn't decide what the merge does:

- **Place and check:** a rules-pass finding takes its place and check from the module's finding, by fingerprint. A
  recommendation that names no given finding is ignored.
- **Level:** capped by the module's level. A new `error` or `warning` can be a blocker; a `note` at most a follow-up.
- **The review's findings** are never changed or dropped. An overlap adds "the rules pass says this also breaks …" to
  the review's finding, unless the rules pass rates the breach more severe. Then the breach is posted as its own
  finding that points at the review's.
- **Labels:** findings from the rules pass say so, and name their check.
- **Gaps:** a new module finding the rules pass left out is posted from the module's own text, so a breach is never
  lost. If the rules pass doesn't finish, the review posts alone, with a note.
- **Re-reviews:** an earlier rules-pass finding is fixed or still open depending on whether the module still finds its
  fingerprint. No model is involved.

A `schedule` or `workflow_dispatch` from the caller runs only the modules, in repository mode, with no model. The
results stay in the run's `reviewer-modules` artifact, and are sent to the results sink when `send_results` is on.

The check workflow ([check.md](check.md)) is a second reusable workflow, `check.yml`, with two jobs of its own, `scan`
and `check`. It runs the same modules in diff mode on every pull request, with no model, and posts each module's
result as a GitHub check that a ruleset can require. It shares the module runner with the review and nothing else:
a review and a check of the same commit each do their own scan, and the check never reads the rules pass.

## Context bundle

`prepare` writes, before the model starts:

- the diff and commits against the merge base, and a worktree at the merge base;
- the PR description;
- CI state, with the log tail of each failed job;
- the bot's prior findings, with the replies on their threads, and any feedback;
- `skill/review/team-context.md`, the bar shared by every repository;
- the repository's `REVIEW.md`, `CLAUDE.md`, `AGENTS.md` and `CODEOWNERS` **from the base branch**, so a PR can't rewrite the bar it is judged by.

It deletes `.claude/`, `.mcp.json`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `AGENTS.override.md` at any depth in both trees, since a PR controls them. It also deletes every symlink in both trees. The diff still shows each link's target as text, and the manifest lists what was removed.

**Written code first.** `diff.patch`, `diffstat.txt` and `delta.patch` cover only files people wrote. Generated and lock files (`generatedPaths` plus the lock-file defaults) go to `generated-diffstat.txt`, with the first 60 patch lines of up to 8 of them in `generated-sample.patch` (the largest file in each of the directories with the most changed lines). This keeps a PR with a large generated or vendored diff within the model's context and the run's budget. Specialists are chosen from the written files only. The trade-off: hand-written code placed under a `generatedPaths` directory is seen only if the sample or the listing gives it away. `generatedPaths` comes from the base branch, so a PR can't widen it.

## Claude Code invocation

`scripts/run-claude.sh` runs, in the `work/` directory:

```bash
claude -p "$(cat context/prompt.md)" \
  --restricted --strict-mcp-config \
  --permission-mode dontAsk --permission-prompts none \
  --allowedTools "Read,Grep,Glob,Agent" \
  --disallowedTools "Edit,Write,NotebookEdit,WebFetch,WebSearch,ScheduleWakeup" \
  --agents agents.json \
  --append-system-prompt "$(cat skill/review/SKILL.md)" \
  --json-schema "$(cat schema/findings.schema.json)" \
  --output-format stream-json --verbose --forward-subagent-text \
  --no-session-persistence \
  --model "$MODEL" --max-budget-usd "$MAX_BUDGET_USD"
```

- **No shell, no network tools.** `--restricted` removes Bash and the other code-running tools and WebFetch, ignores settings files (so a PR's `.claude/settings.json` can't add hooks), and confines file tools to the working directory. `--strict-mcp-config` loads no MCP servers. Anything not pre-approved is denied, never asked.
- **No builds or test suites.** CI already ran them; the bundle has the results. Claims only a local run could settle are marked `needsRun`.
- **No writes.** The only output is the structured result, which the poster validates and sanitises.
- **Subagents run in the foreground** (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`), so each Agent call returns its report and the session ends when the review does.
- **Subagents** come from `agents/`: ECC reviewer agents, vendored unchanged, given read-only tools and a note that there is no shell.
- **The skill** is passed as a system prompt addition, so CI doesn't depend on skill discovery. `skill/review/` is still a normal skill for local use.
- **One credential.** The step gets only the chosen provider's credential. On Bedrock, `REVIEWER_BEDROCK_AUTH` says which: `role`, the credentials the step before assumed through OIDC, or `key`, the Bedrock API key, on a run Dependabot started. `run-claude.sh` checks the provider, credential and region pairing, unsets every other credential variable, and drops the OIDC request variables, so the model's process can't request a token.

The session is streamed to the step log, and written to `transcript.jsonl` (raw) and `transcript.md` (readable). A separate step redacts both, also when the review fails or times out, and uploads them as the `reviewer-transcript` artifact for 14 days. If redaction fails, neither file is uploaded.

## The review skill

The skill (`skill/review/SKILL.md`) builds on the ECC `code-reviewer` agent and doesn't redefine how to review. Its steps:

1. **Context.** Read the PR body and commits, the diff against the merge base, `team-context.md`, the repository's `REVIEW.md`, prior findings and, for a re-review, the feedback.
2. **Fan out with subagents.** `code-reviewer` always runs. Specialists are picked from the changed paths: `typescript-reviewer` for `.ts`/`.tsx`, `rust-reviewer` for `.rs`, `python-reviewer` for `.py`; `security-reviewer` when the diff touches auth, credentials, input parsing, the filesystem or the network; `silent-failure-hunter` when it changes error handling. Each agent gets the same context bundle.
3. **Verify.** Re-read every candidate finding at its cited line at the head SHA. Drop anything that can't be confirmed. Mark claims that only a local run could settle `needsRun`.
4. **Deduplicate and grade.** Merge overlapping findings and assign a level.
5. **Re-review only.** Give each earlier finding a status of `fixed`, `open` or `moot`, with evidence, and review only the delta since the last reviewed SHA plus anything the feedback reopens.
6. **Emit `findings.json`.** The skill posts nothing itself.

The skill reviews code, tests, behavioural config and workflows in full, checks the generated sample against the description, and reads only a few hunks of data files that aren't listed as generated (goldens, fixtures, tables, licence texts), suggesting a `generatedPaths` line when they dominate. It rates risk by how likely the change is to break something for users; migrations, CI and deployment, packaging and release, and auth are high.

## Finding levels

| Level | Meaning | Effect on the verdict |
|---|---|---|
| **blocker** | A bug, security hole or data loss on a touched path; a regression against the base; or a breach of the repository's `REVIEW.md` bar | Any blocker means `REQUEST_CHANGES` |
| **follow-up** | Real, but safe to merge and fix later: maintainability, a missing test (a blocker only when `REVIEW.md` makes it one), an inaccurate PR description or changelog, unneeded or duplicated docs, or missing limits stated only in the PR body | Doesn't block |
| **nit** | Wording, naming, small cleanups | Doesn't block. At most 5 are posted; the rest are counted in the summary |

## findings.json

`schema/findings.schema.json` (JSON Schema draft-07, which `claude --json-schema` accepts) describes the model's output and nothing else. Run metadata (PR, head SHA, merge base, mode, scope) comes from the gate and `prepare`, never from the model.

```json
{
  "risk": { "level": "low|medium|high", "reasons": ["…"] },
  "summary": "…",
  "findings": [
    { "id": "B1", "level": "blocker", "path": "src/x.ts", "line": 42, "endLine": 44,
      "title": "…", "evidence": "…", "fix": "…", "confidence": "high", "needsRun": false }
  ],
  "priorFindings": [ { "id": "B1", "status": "fixed|open|moot", "evidence": "…" } ],
  "escalate": { "needed": true, "reason": "…", "paths": ["native/src/…"] },
  "ci": { "state": "pass|fail|pending", "notes": "…" },
  "reviewMdSuggestions": ["…"]
}
```

`confidence` is `high` or `medium`. Code owners are resolved by the poster, not carried on findings. The poster renumbers a new finding whose id collides with a prior one or doesn't match its level.

## Verdict and approval policy

The model reports findings, risk and escalation. The **poster derives the verdict** from them and the rules below (`poster/src/policy.ts`). The model has no verdict field, so it can't approve past its findings. The only way it holds back an approval its findings would allow is by escalating, and that also requests a person's review.

| Condition | Posted review |
|---|---|
| Any blocker | `REQUEST_CHANGES` |
| No blocker, and every low-risk rule holds | `APPROVE` |
| Otherwise | `COMMENT`, and escalate if needed |

**Low-risk rules**, all required:

- approvals are switched on for the repository (`allow_approve` in the caller);
- no blockers, new or prior and still open, and no `needsRun` findings;
- CI is green at the head SHA, not counting the reviewer's own run; no checks at all doesn't count as green;
- the diff touches no high-risk path: `.github/`, `REVIEW.md` and `CODEOWNERS` always, plus those listed in `REVIEW.md`. Issue and pull request templates (`.github/ISSUE_TEMPLATE/`, `.github/PULL_REQUEST_TEMPLATE/`, `.github/pull_request_template.md`, `.github/PULL_REQUEST_TEMPLATE.md`) are outside the built-in `.github/` entry, since no workflow runs them; a repository that wants them high-risk lists them in `REVIEW.md`;
- the PR isn't from a fork and isn't authored by a bot;
- the head hasn't moved since the reviewed SHA, and the review wasn't summary-only;
- the review doesn't [escalate](#escalation): when it asks a person to decide (high risk, or a design question the model can't settle), the approval is left to that person.

**Dependency PRs.** For a PR whose author is listed in `REVIEW.md` `dependencyUpdates.authors`, the poster checks deterministic guards (`poster/src/dependency.ts`). When all of them hold, the high-risk-path and bot-author rules are lifted and every other rule still applies:

- every commit on the PR is authored by a listed author or pusher, and committed by that same bot, or by GitHub (`web-flow`) with a verified signature, as Dependabot's commits are; there are no merge commits and fewer than 250 commits;
- the PR is from the same repository;
- every changed file is modified (not added, removed or renamed) and is one of:
  - a lock file (the built-in list above);
  - a `pinFiles` path from `REVIEW.md`;
  - a manifest (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Gemfile`, `composer.json`, `requirements*.txt`) or a workflow or composite action under `.github/workflows/` or `.github/actions/`, whose diff changes only version strings, commit SHAs and `# vX` comments: with those replaced by placeholders, the removed and added lines are the same. A new script, dependency name, step or `run:` line fails this check;
- no changed line bumps the reviewer itself (its reusable workflow or `reviewer_ref`): changing the approver needs a person.

`REVIEW.md`, `CODEOWNERS` and `.github/dependabot.yml` never pass. When the guards fail, the summary lists why, and the usual rules apply.

On a PR the guards admit, a `needsRun` finding that is a follow-up or a nit and whose `knownGap` names a gap declared in `REVIEW.md` `dependencyUpdates.knownGaps` doesn't withhold approval. Those gaps are CI jobs that don't run for the bot's PRs (Dependabot runs get no OIDC token and only Dependabot secrets). The finding is still posted, marked with the gap. A `knownGap` that names no declared gap is dropped, and any other `needsRun` finding withholds approval as usual. The model chooses whether to mark `needsRun` at all, so letting it say that a finding only restates a gap gives it no new power. The gap ids come only from the base branch.

When a PR isn't approved, the summary says which rules failed. The model's `risk.level` and `escalate` never stop a merge: anything that must is a blocker. They hold back the bot's approval through the escalation rule above. There is no size limit on approvals.

If the settings block in `REVIEW.md` doesn't parse, approval is off and the summary says why.

Bot approvals count toward required reviews in branch protection and rulesets when the app has the **Contents** read and write permission ([quickstart](../README.md#quickstart)). So these rules are a security boundary, and changes to them or to anything that feeds them (the poster, the schema, `REVIEW.md` parsing) deserve a second human's review.

## Escalation

The bot escalates when any of these holds:

- a blocker sits on a path with an owner;
- `risk.level` is `high`;
- the model sets `escalate.needed`, for example when a finding needs a design decision.

An escalated review is never an approval: with no blocker it is a `COMMENT`, and the summary says the review asks a person to decide. A dependency PR's exemption doesn't lift this.

The poster resolves `CODEOWNERS` for the relevant paths (the last matching pattern wins, as on GitHub), requests those users and teams as reviewers, and mentions them in the summary with a one-line reason. It never requests the PR author, and never re-requests someone who has already reviewed the current head. It reads `CODEOWNERS` from `.github/`, the root or `docs/`, on the base branch. If there is none, it mentions the repository admins instead and flags the missing file as a follow-up.

## Re-review

- Only on request: `review`, `rereview <feedback>`, a reply in a finding thread, or requesting the team again. A push never starts one.
- The re-review covers the commits since the last reviewed SHA. That SHA and the open and moot findings are stored in a hidden marker in the bot's summary: `<!-- reviewer:state {"v":1,"sha":…,"findings":[…]} -->`. Each inline comment carries `<!-- reviewer:finding <id> -->`, which ties its thread to the finding.
- **Fixed findings:** the poster replies "Fixed in `<sha>`" and resolves the thread.
- **Still-open findings** stay open and are restated in the new summary.
- **Same head again:** a `review` or team request on a head already reviewed re-checks the earlier findings and any feedback, with no fresh fan-out, so the same code doesn't collect new findings on each pass. `review full` asks for a fresh pass.
- **Force-pushes:** if the old SHA is no longer an ancestor of the head, the bot falls back to a full review and says so.

## Feedback

Feedback is a `rereview <text>` comment, or a reply mentioning the handle in one of the bot's finding threads. Either one starts a re-review with the feedback as input.

- **"Intentional" or "won't fix: <reason>"** on a finding: the bot marks it `moot` with that reason, and keeps it out of later reviews unless the code changes again.
- **"Wrong, because …":** the bot re-verifies against the code, then withdraws the finding or explains why it stands.
- **Feedback that shows a gap in the repository's bar:** the summary suggests a `REVIEW.md` line. The bot never edits the file.

## Output format

- **One review per run, posted atomically:** the verdict, a summary body and inline comments.
- **Summary body:**
  - a tally line, for example `2 blockers · 3 follow-ups · 1 nit`;
  - the verdict and why;
  - escalations;
  - every finding the tally counts, listed by level (Blockers, Follow-ups, Nits), one line each with its location: earlier findings still open first, then new ones. Lists, not a table, because GitHub squeezes tables into narrow columns;
  - on a re-review, earlier findings that were fixed or no longer apply, with evidence, in a collapsed "Resolved since the last review" block;
  - CI state;
  - the hidden state marker.
- **Inline comments:** `**[blocker] Title**`, then the evidence, the fix, and the `needs-run` flag when it applies.
- **Findings on lines outside the diff** go into the summary under "Additional findings".
- No inline comment repeats what CI already reports.

## Approvals and pushes

The bot's approval stays through later pushes, like a human approval in a repository that doesn't dismiss stale approvals: a merge commit from the base branch or a small follow-up commit shouldn't cost the approval. The approval is recorded on the commit it reviewed, and the summary names that commit. Only a newer review from the bot that isn't an approval, or `stop`, withdraws it. This is an accepted risk; see [security-model.md](security-model.md#accepted-risk-approvals-survive-pushes).

A change request from the bot lasts until the bot posts a review with no blocker. GitHub's review decision keeps each reviewer's latest approval or change request, and a comment doesn't replace either, so a clean review that only comments (for example, one that escalates to a person) would leave the pull request blocked. When the bot posts a review that isn't a change request, it dismisses its own earlier change requests on the pull request, with a message that names the commit of the clean review. It never dismisses a person's review. A dismissal GitHub refuses is reported in the run summary and doesn't fail the run. A review that still has a blocker leaves the earlier change requests as they are: the new one is the one GitHub counts.

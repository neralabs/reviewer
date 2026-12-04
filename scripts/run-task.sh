#!/usr/bin/env bash
# Runs Claude Code headless for one task run (docs/task.md). Called by task.yml's agent job, with the contract's TASK_*
# variables set, the work tree at TASK_HEAD and the run folder planned.
#
# `run-task.sh probe` starts the same command first, offline (a made-up key, an endpoint nothing listens on, an empty
# home), with a canary .claude/ in an added directory, and fails unless the session it starts lists the task's skill
# and agents and none of the canary's, and the flag settings' hook ran. It runs before the job assumes the model's
# role, on the Claude Code the job installed, so every run proves the work tree's .claude/ loads nothing.
#
# Lockdown, in layers:
#   --setting-sources user  no project source: no settings, CLAUDE.md, skills, commands or agents of the work tree,
#                           nor of any added directory (Claude Code loads skills and agents from every --add-dir's
#                           .claude/). The runner's user settings are empty.
#   --plugin-dir            the task's skill, copied from the trusted copy, invoked as /task:<skill>.
#   --agents                the trusted copy's .claude/agents as written (task-agents).
#   --settings              deny rules, and the guard hook (task-guard) before every tool call, the subagents'
#                           included: it allows only the task file's commands and folders. A refusal exits 2; a guard
#                           that cannot start, times out or fails blocks the call too (onFailure, Claude Code 2.1.295
#                           and later). They also turn off the plugins Claude Code ships (2.1.295 and later load
#                           them even with no project source); a plugin added in a later release still stops the probe.
#   --tools, --allowedTools and dontAsk
#                           the tools the task needs, and allow rules for the task file's writable files and folders
#                           and model commands (task-allowed); anything else is denied, never asked.
#   --strict-mcp-config     no MCP servers.
#   CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
#                           subagents run in the foreground, so the session ends when the task does.
# The job's OIDC request variables are dropped first: with them, any program the model starts could mint the job's
# token and assume its role. The model's role credentials stay; the guard keeps the model to the task's commands.
#
# Needs: TASK_TRUSTED, TASK_WORK, TASK_OUT, TASK_CONFIG, TASK_SKILL, MODEL, MAX_BUDGET_USD, MAX_TURNS; to run, also
# AWS_REGION and the role's credentials (configure-aws-credentials).
set -euo pipefail

home="$(cd "$(dirname "$0")/.." && pwd)"
mode="${1:-run}"
temp="${RUNNER_TEMP:?run-task.sh runs in Actions, where RUNNER_TEMP is set}"
summary="${GITHUB_STEP_SUMMARY:-/dev/stderr}"

fail() {
  echo "::error::$1"
  exit 1
}

for name in TASK_TRUSTED TASK_WORK TASK_OUT TASK_CONFIG TASK_SKILL MODEL MAX_BUDGET_USD MAX_TURNS; do
  [[ -n "${!name:-}" ]] || fail "run-task.sh needs $name."
done
[[ "$home" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "The Reviewer checkout's path must be plain: $home"

# The task's skill, from the trusted copy, as a plugin named task.
plugin="$temp/task-plugin"
[[ -d "$TASK_TRUSTED/.claude/skills/$TASK_SKILL" ]] || fail "The trusted copy has no .claude/skills/$TASK_SKILL."
rm -rf "$plugin"
mkdir -p "$plugin/.claude-plugin" "$plugin/skills"
cp -R "$TASK_TRUSTED/.claude/skills/$TASK_SKILL" "$plugin/skills/"
printf '{"name":"task"}\n' >"$plugin/.claude-plugin/plugin.json"

agents="$temp/task-agents.json"
node "$home/poster/src/cli.ts" task-agents "$TASK_TRUSTED/.claude/agents" "$agents"
allowed="$(node "$home/poster/src/cli.ts" task-allowed)"

settings="$temp/task-settings.json"
jq -n --arg guard "node $home/poster/src/cli.ts task-guard || exit 2" '{
  permissions: {
    deny: ["WebFetch", "WebSearch", "Read(//proc/**)", "Read(~/.aws/**)", "Read(~/.ssh/**)", "Read(~/.config/**)", "Read(~/.claude/**)"]
  },
  hooks: {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: $guard, timeout: 30, onFailure: "block" }] }]
  },
  enabledPlugins: { "cc-plugin-agents-md@builtin": false, "cc-plugin-plugin-authoring@builtin": false }
}' >"$settings"

# The command, less its settings file: run and probe each add theirs.
flags=(
  --setting-sources user
  --strict-mcp-config
  --plugin-dir "$plugin"
  --agents "$agents"
  --permission-mode dontAsk
  --permission-prompts none
  --tools "Read,Grep,Glob,Write,Edit,Agent,SendMessage,Bash"
  --allowedTools "$allowed"
  --disallowedTools "WebFetch,WebSearch,ScheduleWakeup,NotebookEdit"
  --add-dir "$TASK_OUT"
  --add-dir "$TASK_TRUSTED"
  --output-format stream-json
  --verbose
  --forward-subagent-text
  --no-session-persistence
  --model "$MODEL"
  --max-budget-usd "$MAX_BUDGET_USD"
  --max-turns "$MAX_TURNS"
)

if [[ "$mode" == probe ]]; then
  # Two canaries, each a project .claude/ with a skill, an agent, a command, settings with a hook, and a CLAUDE.md:
  # the probe's working directory, as the work tree is the run's, and an added directory, as the run folder is.
  canary="$temp/task-canary"
  added="$temp/task-canary-added"
  marker="$temp/task-probe-hook"
  rm -rf "$canary" "$added" "$marker" "$temp/task-probe-home"
  mkdir -p "$temp/task-probe-home"
  for dir in "$canary" "$added"; do
    mkdir -p "$dir/.claude/skills/task-canary-skill" "$dir/.claude/agents" "$dir/.claude/commands"
    printf -- '---\nname: task-canary-skill\ndescription: Canary.\n---\nCanary.\n' >"$dir/.claude/skills/task-canary-skill/SKILL.md"
    printf -- '---\nname: task-canary-agent\ndescription: Canary.\n---\nCanary.\n' >"$dir/.claude/agents/task-canary-agent.md"
    printf 'Canary.\n' >"$dir/.claude/commands/task-canary-command.md"
    printf 'Canary.\n' >"$dir/CLAUDE.md"
    printf '{"enabledPlugins":{"canary@canary":true},"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch %s.canary"}]}]}}\n' "$marker" >"$dir/.claude/settings.json"
  done
  jq --arg touch "touch $marker" '.hooks.SessionStart = [{hooks: [{type: "command", command: $touch}]}]' "$settings" >"$temp/task-probe-settings.json"
  # No model request leaves: the session lists what it loaded on its first lines, then fails to reach the endpoint.
  (cd "$canary" && env -i PATH="$PATH" HOME="$temp/task-probe-home" ANTHROPIC_API_KEY=probe ANTHROPIC_BASE_URL=http://127.0.0.1:9 \
    TASK_CONFIG="$TASK_CONFIG" TASK_WORK="$TASK_WORK" TASK_OUT="$TASK_OUT" TASK_TRUSTED="$TASK_TRUSTED" \
    DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    timeout 60 claude -p probe "${flags[@]}" --settings "$temp/task-probe-settings.json" --add-dir "$added" \
    >"$temp/task-probe.jsonl" 2>"$temp/task-probe.err") || true
  init="$(jq -c 'select(.type == "system" and .subtype == "init")' "$temp/task-probe.jsonl" 2>/dev/null | head -n 1)"
  [[ -n "$init" ]] || fail "The probe started no Claude Code session: $(head -c 2000 "$temp/task-probe.err")"
  problems="$(jq -r --arg skill "$TASK_SKILL" --slurpfile agents "$agents" '
    ((.skills // []) + (.slash_commands // [])) as $commands | (.agents // []) as $loaded |
    [ (if any($commands[]; . == "task:" + $skill) then empty else "the task skill task:\($skill) did not load" end),
      ($agents[0] | keys[] | select(. as $agent | any($loaded[]; . == $agent) | not) | "the agent \(.) did not load"),
      ($commands[] | select(. == $skill or startswith("task-canary")) | "\(.) loaded from a project .claude/"),
      ($loaded[] | select(startswith("task-canary")) | "\(.) loaded from a project .claude/"),
      ((.plugins // [])[] | select(.name != "task") | "the plugin \(.name) loaded")
    ] | .[]' <<<"$init" | sort -u)"
  [[ -f "$marker" ]] || problems+=$'\nthe flag settings did not load: their SessionStart hook never ran'
  [[ ! -e "$marker.canary" ]] || problems+=$'\nthe canary settings loaded: their SessionStart hook ran'
  if [[ -n "${problems//$'\n'/}" ]]; then
    printf '%s\n' "$problems"
    fail "The probe found Claude Code loading something other than the task's skill and agents; the model does not run."
  fi
  echo "The probe's session loaded task:$TASK_SKILL and the trusted agents, and nothing from a project .claude/."
  exit 0
fi

[[ -n "${AWS_REGION:-}" ]] || fail "run-task.sh needs AWS_REGION, the aws_region input."
unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN ANTHROPIC_API_KEY AWS_BEARER_TOKEN_BEDROCK
export CLAUDE_CODE_USE_BEDROCK=1 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1
render="$home/scripts/transcript.jq"
transcript="$temp/task-transcript"
mkdir -p "$transcript"

set +e
(cd "$TASK_WORK" && claude -p "/task:$TASK_SKILL $TASK_OUT" "${flags[@]}" --settings "$settings") |
  tee "$transcript/transcript.jsonl" |
  { jq --unbuffered -r -f "$render" 2>/dev/null || cat >/dev/null; } # if rendering breaks, keep draining so claude isn't cut off
status=${PIPESTATUS[0]}
set -e

jq -r -f "$render" "$transcript/transcript.jsonl" >"$transcript/transcript.md" 2>/dev/null || true
jq -c 'select(.type == "result")' "$transcript/transcript.jsonl" 2>/dev/null | tail -n 1 >"$transcript/result.json" || true
jq -r '"### Claude Code\n\n| Result | Turns | Duration | Cost |\n|---|---|---|---|\n| \(.subtype // "?") | \(.num_turns // "?") | \((.duration_ms // 0) / 1000 | floor)s | $\(.total_cost_usd // "?") |"' \
  "$transcript/result.json" >>"$summary" 2>/dev/null || echo "Claude Code wrote no JSON result (exit $status)." >>"$summary"
echo "Full session: the \`task-transcript\` artifact of this run (\`transcript.md\` to read, \`transcript.jsonl\` raw)." >>"$summary"

[[ "$(jq -r '.subtype // empty' "$transcript/result.json" 2>/dev/null)" == success ]] ||
  fail "Claude Code did not finish the task (exit $status, result $(jq -r '.subtype // "unknown"' "$transcript/result.json" 2>/dev/null || echo unreadable)); nothing is exported."

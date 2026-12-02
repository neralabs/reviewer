#!/usr/bin/env bash
# Runs Claude Code headless for one review. Called by the review job with the
# working directory set to work/ (pr/, base/, context/, agents.json).
#
# Lockdown, in layers:
#   --restricted          no Bash or other code-running tools, no WebFetch; user,
#                         project and local settings files ignored (so a PR's
#                         .claude/settings.json can't add hooks or env); file
#                         tools confined to the working directory.
#   --strict-mcp-config   no MCP servers.
#   dontAsk + no prompts  anything not pre-approved is denied, never asked.
#   --disallowedTools     no edits, no web search, no ScheduleWakeup.
#   CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
#                         subagents run in the foreground, so each Agent call returns its report and the
#                         session ends when the review does. In the background (the default) the main
#                         agent emitted findings before its subagents reported, then scheduled a
#                         20-minute wakeup and idled on the runner.
# The process holds one model credential and nothing else secret: no GitHub token, and no way to request the job's
# OIDC token. Scope the key, or the role, to invoking the reviewer's model only.
#
# The first pass (the review) uses the defaults below. The rules pass sets PROMPT_FILE, SYSTEM_FILE, SCHEMA_FILE,
# ALLOWED_TOOLS (Read only), AGENTS_FILE= (none) and OUTPUT_FILE to run the same way with its own inputs.
#
# Needs: REVIEWER_PROVIDER (anthropic or bedrock), MODEL (a pinned model id; on Bedrock also an inference
# profile), MAX_BUDGET_USD, and the provider's credential: ANTHROPIC_API_KEY for anthropic; for bedrock,
# AWS_REGION and REVIEWER_BEDROCK_AUTH: `role`, the role credentials configure-aws-credentials exported through
# the job's OIDC token, or `key`, AWS_BEARER_TOKEN_BEDROCK (Dependabot's runs, which get no OIDC role).
set -euo pipefail

home="$(cd "$(dirname "$0")/.." && pwd)"
prompt_file="${PROMPT_FILE:-context/prompt.md}"
system_file="${SYSTEM_FILE:-$home/skill/review/SKILL.md}"
schema_file="${SCHEMA_FILE:-$home/schema/findings.schema.json}"
allowed_tools="${ALLOWED_TOOLS:-Read,Grep,Glob,Agent}"
agents_file="${AGENTS_FILE-agents.json}"
output_file="${OUTPUT_FILE:-findings.json}"
agents=()
if [[ -n "$agents_file" ]]; then agents=(--agents "$agents_file"); fi
summary="${GITHUB_STEP_SUMMARY:-/dev/stderr}"

fail() {
  echo "::error::$1"
  exit 1
}

[[ -n "${MODEL:-}" ]] || fail "The caller must set the model input to a pinned model id."
case "${REVIEWER_PROVIDER:-}" in
  anthropic)
    [[ -n "${ANTHROPIC_API_KEY:-}" ]] || fail "provider is anthropic but REVIEWER_ANTHROPIC_API_KEY is empty. Pass it in the caller's secrets."
    unset AWS_BEARER_TOKEN_BEDROCK AWS_REGION AWS_DEFAULT_REGION AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN CLAUDE_CODE_USE_BEDROCK
    ;;
  bedrock)
    case "${REVIEWER_BEDROCK_AUTH:-}" in
      role)
        [[ -n "${AWS_ACCESS_KEY_ID:-}" && -n "${AWS_SECRET_ACCESS_KEY:-}" ]] ||
          fail "provider is bedrock with role auth but the job holds no role credentials: the Assume the model's role step must run first."
        unset AWS_BEARER_TOKEN_BEDROCK
        ;;
      key)
        [[ -n "${AWS_BEARER_TOKEN_BEDROCK:-}" ]] || fail "provider is bedrock with key auth (a Dependabot run) but REVIEWER_BEDROCK_API_KEY is empty. Store it as a Dependabot secret and pass it in the caller's secrets."
        unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
        ;;
      *)
        fail "REVIEWER_BEDROCK_AUTH must be role or key, not '${REVIEWER_BEDROCK_AUTH:-}'."
        ;;
    esac
    [[ -n "${AWS_REGION:-}" ]] || fail "provider is bedrock but the aws_region input is empty."
    unset ANTHROPIC_API_KEY
    export CLAUDE_CODE_USE_BEDROCK=1
    ;;
  *)
    fail "The provider input must be anthropic or bedrock, not '${REVIEWER_PROVIDER:-}'."
    ;;
esac

# Readable view of the stream-json session (scripts/transcript.jq). Printed to the step log as it happens (watch the
# Review step of the running job), and written to transcript.md for the reviewer-transcript artifact.
render="$home/scripts/transcript.jq"

# The job can request an OIDC token (id-token: write, for the role); the model never can.
unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN
export CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1

set +e
claude -p "$(cat "$prompt_file")" \
  --restricted \
  --strict-mcp-config \
  --permission-mode dontAsk \
  --permission-prompts none \
  --allowedTools "$allowed_tools" \
  --disallowedTools "Edit,Write,NotebookEdit,WebFetch,WebSearch,ScheduleWakeup" \
  "${agents[@]}" \
  --append-system-prompt "$(cat "$system_file")" \
  --json-schema "$(cat "$schema_file")" \
  --output-format stream-json \
  --verbose \
  --forward-subagent-text \
  --no-session-persistence \
  --model "$MODEL" \
  --max-budget-usd "$MAX_BUDGET_USD" |
  tee transcript.jsonl |
  { jq --unbuffered -r -f "$render" 2>/dev/null || cat >/dev/null; } # if rendering breaks, keep draining so claude isn't cut off
status=${PIPESTATUS[0]}
set -e

jq -r -f "$render" transcript.jsonl >transcript.md 2>/dev/null || true

# Subagents run in the background: the main session ends a turn, then resumes when they report. So the
# stream can hold several result lines, and the structured output need not be on the last one (a final
# wakeup turn can end without it). Cost and turns come from the last result; findings from the last
# result that carries structured output.
jq -c 'select(.type == "result")' transcript.jsonl 2>/dev/null | tail -n 1 >claude-result.json || true
jq -c 'select(.type == "result" and (.structured_output | type) == "object") | .structured_output' transcript.jsonl 2>/dev/null |
  tail -n 1 >"$output_file" || true

jq -r '"### Claude Code\n\n| Result | Turns | Duration | Cost |\n|---|---|---|---|\n| \(.subtype // "?") | \(.num_turns // "?") | \((.duration_ms // 0) / 1000 | floor)s | $\(.total_cost_usd // "?") |"' \
  claude-result.json >>"$summary" 2>/dev/null || echo "Claude Code wrote no JSON result (exit $status)." >>"$summary"
echo "Full session: the \`reviewer-transcript\` artifact of this run (\`transcript.md\` to read, \`transcript.jsonl\` raw)." >>"$summary"

if ! jq -e 'objects' "$output_file" >/dev/null 2>&1; then
  echo "::error::Claude Code returned no structured output (exit $status, result $(jq -r '.subtype // "unknown"' claude-result.json 2>/dev/null || echo unreadable))."
  jq -r '.result // empty' claude-result.json 2>/dev/null | head -c 4000 || true
  exit 1
fi

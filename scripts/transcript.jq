# Readable view of a Claude Code stream-json session (run-claude.sh, run-task.sh): main and subagent text, each tool
# call with its input, and tool results, cut to keep it skimmable.
  def cut($n): if (. | length) > $n then .[0:$n] + " …" else . end;
  (if .parent_tool_use_id then "subagent" else "main" end) as $who |
  if .type == "assistant" then
    .message.content[]? |
    if .type == "thinking" then "\n_\($who) is thinking:_ \(.thinking // "" | gsub("\n"; " ") | cut(400))"
    elif .type == "text" then "\n**\($who)**: \(.text)"
    elif .type == "tool_use" then "\n`\($who)` → **\(.name)** `\(.input | tojson | cut(300))`"
    else empty end
  elif .type == "user" then
    .message.content[]? | select(type == "object" and .type == "tool_result") |
    "\n> \((.content | if type == "array" then map(.text? // "") | join(" ") else tostring end) | gsub("\n"; " ") | cut(500))"
  elif .type == "result" then
    "\n---\n**Result:** \(.subtype), \(.num_turns) turns, \((.duration_ms // 0) / 1000 | floor)s, $\(.total_cost_usd)"
  else empty end

Minimal Claude Code CLI proxy. Wraps `claude -p` subprocess and exposes Anthropic + OpenAI-compatible HTTP endpoints.

Uses `@anthropic-ai/claude-code` (interactive CLI, routes to Max plan) — NOT `@anthropic-ai/claude-agent-sdk` (programmatic SDK, routes to Extra Usage).

Env vars:
- `CLAUDE_CODE_OAUTH_TOKEN` — required, from `claude setup-token`
- `PROXY_TOKEN` — optional bearer token for auth
- `CLAUDE_PROXY_PORT` — default 4823

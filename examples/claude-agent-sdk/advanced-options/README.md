# claude-agent-sdk/advanced-options (Claude Agent SDK Advanced Options)

Inspect the five configured SDK variants before running them. They include automatic Bash approval when the SDK reports sandboxing, local listener permission, verbose CLI output, user settings, and a high subagent concurrency setting. These options change host execution and data exposure; they do not establish an OS isolation boundary.

## Review agent permissions before running

```bash
npx promptfoo@latest init --example claude-agent-sdk/advanced-options
cd claude-agent-sdk/advanced-options
```

Do not use `bypassPermissions` or `allow_dangerously_skip_permissions` as a default automation recipe. Verify SDK sandbox availability and fail-closed behavior, inspect loaded user/project settings and executable paths, restrict host credentials and network access, and start with one reviewed variant in a disposable isolated environment. Anthropic or the configured model service receives agent inputs and tool context; agent turns and subagents can add calls beyond the five planned rows. Disable result sharing and review local cache, debug logs, and SDK traces separately. See the [Claude Agent SDK provider reference](https://www.promptfoo.dev/docs/providers/claude-agent-sdk/).

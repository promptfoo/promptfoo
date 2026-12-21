---
title: Claude Managed Agents
description: Evaluate hosted Claude Managed Agents and dynamic workflows in isolated sessions, with token and cost reporting and automatic cleanup.
sidebar_position: 3
---

# Claude Managed Agents

The `anthropic:managed-agents` provider evaluates [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/quickstart), Anthropic's hosted agent service. Each test case runs in a fresh session: Promptfoo sends the prompt as one user message, waits for the agent to finish, and grades its final message.

For agents that run locally through Claude Code, use the [Claude Agent SDK provider](./claude-agent-sdk.md).

## Existing agents

Set `ANTHROPIC_API_KEY` to a key with Managed Agents access, then provide your agent and cloud environment IDs:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{question}}'
providers:
  - id: anthropic:managed-agents
    config:
      agent_id: agent_your_agent
      environment_id: env_your_environment
tests:
  - vars:
      question: What is 17 plus 25? Reply with only the number.
    assert:
      - type: equals
        value: '42'
```

You can also put the agent ID in the provider ID: `anthropic:managed-agents:agent_your_agent`. That ID takes precedence over `config.agent_id`. Use `agent_version` to pin an existing agent's version.

## Create an agent with dynamic workflows

Use `agent` instead of `agent_id` to create a temporary agent, and `environment` instead of `environment_id` to create a cloud environment. These objects use the Anthropic API's field names.

```yaml
providers:
  - id: anthropic:managed-agents
    config:
      agent:
        name: Document reviewer
        model: claude-sonnet-5
        system: Use a dynamic workflow to review each supplied document, then combine the findings.
        multiagent:
          type: multiagent_20261001
          workflows:
            type: enabled
          subagents:
            type: disabled
      environment:
        name: Review environment
        config:
          type: cloud
          networking:
            type: limited
            allowed_hosts: []
            allow_package_managers: false
      session:
        budget:
          type: limit
          max_list_cost:
            amount: '100'
            currency: USD
```

The budget is in whole **cents**, so `'100'` means $1 of list-cost usage. Configure the agent's `tools`, `mcp_servers`, `skills`, and workflow `predefined_agents` as needed. See Anthropic's [multiagent configuration](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration).

Enabling workflows gives the agent access to them; your prompt should ask it to use one. Promptfoo waits until every workflow run it has seen has ended and the session then goes idle with `end_turn`, so an interim "workflow started" message is never graded.

## Configuration

| Option                           | Description                                                                                                                                                                                                                            |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_id` / `agent`             | Exactly one: existing agent ID or agent creation parameters.                                                                                                                                                                           |
| `agent_version`                  | Optional version number for `agent_id`.                                                                                                                                                                                                |
| `environment_id` / `environment` | Exactly one: existing environment ID or environment creation parameters. Only cloud environments are supported.                                                                                                                        |
| `session`                        | Session `title`, `metadata`, `resources`, `vault_ids`, and `budget`.                                                                                                                                                                   |
| `apiKey`                         | Overrides `ANTHROPIC_API_KEY`. Claude Code subscription OAuth is not supported by this hosted API.                                                                                                                                     |
| `apiBaseUrl`                     | Overrides `ANTHROPIC_BASE_URL`; defaults to the Anthropic API.                                                                                                                                                                         |
| `headers`                        | Additional headers sent with every request. An `anthropic-beta` value is ignored, because each Managed Agents request sets its own.                                                                                                    |
| `timeoutMs`                      | Deadline for the call; default `600000` (10 minutes). A request that creates the agent, environment, or session is allowed to finish, for up to 60 seconds, before a timeout or cancellation takes effect, so that it can be archived. |
| `cleanupTimeoutMs`               | Separate deadline for stopping the session and archiving what the call created; default `10000`.                                                                                                                                       |
| `retainSession`                  | Keep a successful session, and any agent or environment created for it, for inspection; default `false`. Failed calls are still cleaned up.                                                                                            |

## Results

The provider returns the agent's last text message as `output`. When the agent ran a workflow, that message must come after the last run ended. Response metadata includes `sessionId`, `agentId`, `environmentId`, `stopReason`, `workflowRuns` (ID, name, status, and result of each run), and `toolCalls` (ID, name, and error status of each tool call on the session's event stream). Tool inputs and outputs stay in the hosted session. Hosted responses are not cached.

Token usage and `cost` come from the session's totals, read after the session has stopped, so they include workflow threads, hosted runtime, and work done while a failed call was being interrupted. Prompt tokens include cache reads and cache creation. Anthropic reports list cost in whole cents, so a session that costs less than half a cent reports `0`. If the usage read fails, the answer is kept and `metadata.usageError` says why.

These are reported as errors: a workflow run that fails or is interrupted, a workflow start that Anthropic refuses, a session that stops for any reason other than `end_turn` (for example `retries_exhausted` or an exhausted budget), and a terminated session. API errors include Anthropic's error type and message.

This provider supports server-executed tools. Custom tools and permission confirmations need a client to act, so they fail the call instead of being granted automatically.

Once the prompt has been sent, Promptfoo does not retry the call, because that would repeat paid hosted work and tool side effects. A rate limit before then can be retried. If the event stream drops, Promptfoo opens a new one and reads the session's history to fill the gap; it gives up after three reconnects in a row that bring no new event and stay open for less than five seconds.

## Cleanup

Promptfoo archives its session when the call ends, then archives any agent or environment it created. Existing agents and environments are left intact.

A failed, timed-out, or cancelled call first requests an interrupt. Anthropic refuses to archive a running session, and an interrupt only takes effect at the session's next safe point, which can be the end of a running tool call, so Promptfoo retries archival until `cleanupTimeoutMs`. Raise it for agents that make long tool calls. [Interrupts do not end dynamic workflow runs](https://platform.claude.com/docs/en/managed-agents/workflow-runs#interrupt-a-session-with-runs-open), and an open run can prevent archival.

If cleanup fails, the call reports an error, `metadata.cleanupErrors` names each resource, and the agent and environment are kept so the session can be inspected in the Anthropic Console. A create request that fails without a response from Anthropic, such as a timeout, a dropped connection, or a gateway error, may still have created the resource; check the Console for it.

Try the [complete example](https://github.com/promptfoo/promptfoo/tree/main/examples/claude-managed-agents), which verifies both the answer and a completed workflow run.

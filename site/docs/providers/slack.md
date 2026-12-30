---
title: Slack Provider
sidebar_label: Slack
description: 'Post eval prompts to Slack, collect top-level human or bot replies, and configure channel permissions, polling, timeouts, and selection of the response.'
---

# Slack Provider

The Slack provider posts each prompt to a Slack conversation and polls its top-level history for a response. Slack and the channel members receive the prompt; the collected reply becomes the provider output. A parallel model provider answers independently: it does not automatically send its answer to Slack for review.

Use a dedicated conversation with participant consent. Polling runs once per second until a match or timeout, so one evaluation row can make many Slack API requests. Run sequentially with `-j 1` to reduce response mix-ups, and use `--no-share` to prevent automatic Cloud sharing. Slack message history and local evaluation storage remain separate retention paths.

## Prerequisites

### Install Dependencies

The Slack provider requires `@slack/web-api@^8.1.1`, installed alongside promptfoo:

```bash
npm install promptfoo @slack/web-api@^8.1.1
```

:::note
The SDK is not installed by default. For a global promptfoo installation, use `npm install -g promptfoo @slack/web-api@^8.1.1` instead.
:::

### Slack App Setup

1. **Create a Slack App**
   - Go to [api.slack.com/apps](https://api.slack.com/apps)
   - Click "Create New App" → "From scratch"
   - Give your app a name and select your workspace

2. **Configure Bot Token Scopes**
   - Navigate to "OAuth & Permissions" in your app settings
   - Add `chat:write` plus the history scope for the conversation type you will use: `channels:history` for a public channel, `groups:history` for a private channel, or `im:history` for a direct message. Invite the bot or otherwise grant it access to that conversation. Do not grant scopes for unused conversation types.

3. **Install App to Workspace**
   - Go to "Install App" in your app settings
   - Click "Install to Workspace"
   - Copy the "Bot User OAuth Token" (starts with `xoxb-`)

4. **Invite Bot to Channel**
   - In Slack, go to the channel where you want to use the bot
   - Type `/invite @YourBotName`

## Configuration

### Environment Variables

```bash
export SLACK_BOT_TOKEN="<scoped-bot-token>"
```

Slack requests respect the `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` environment variables on all supported Node.js versions.

### Basic Configuration

```yaml
providers:
  - id: slack
    config:
      channel: 'C0123456789' # Your channel ID
```

### Provider Formats

Choose one provider format:

```yaml
providers:
  - id: slack
    config:
      channel: C0123456789
```

The equivalent shorthand is `slack:C0123456789` or `slack:channel:C0123456789`. Use `slack:user:U0123456789` to address a user. `SLACK_BOT_TOKEN` is read from the environment; avoid copying a resolved token into configuration.

## Configuration Options

| Option             | Type     | Required | Default                   | Description                                                   |
| ------------------ | -------- | -------- | ------------------------- | ------------------------------------------------------------- |
| `token`            | string   | Yes\*    | `SLACK_BOT_TOKEN` env var | Slack Bot User OAuth Token                                    |
| `channel`          | string   | Yes      | -                         | Channel ID (C...) or User ID (U...)                           |
| `responseStrategy` | string   | No       | `'first'`                 | How to collect responses: `'first'`, `'user'`, or `'timeout'` |
| `waitForUser`      | string   | No       | -                         | User ID to wait for (when using `'user'` strategy)            |
| `timeout`          | number   | No       | 60000                     | Timeout in milliseconds                                       |
| `includeThread`    | boolean  | No       | false                     | Include thread timestamp in output metadata                   |
| `formatMessage`    | function | No       | -                         | Custom message formatting function                            |
| `threadTs`         | string   | No       | -                         | Thread timestamp to reply in                                  |

\*Token is required either in config or as environment variable

Token precedence is `config.token`, provider-scoped `env.SLACK_BOT_TOKEN`, then the process `SLACK_BOT_TOKEN`. Eval-level `env` values are also supported; provider-scoped values take precedence.

## Response Strategies

### First Response (Default)

Captures the first non-bot message after the prompt:

```yaml
providers:
  - id: slack
    config:
      channel: 'C0123456789'
      responseStrategy: 'first'
```

### Specific User

Waits for a response from a specific user:

```yaml
providers:
  - id: slack
    config:
      channel: 'C0123456789'
      responseStrategy: 'user'
      waitForUser: 'U9876543210'
```

### Timeout Collection

Collects all responses until timeout:

```yaml
providers:
  - id: slack
    config:
      channel: 'C0123456789'
      responseStrategy: 'timeout'
      timeout: 300000 # 5 minutes
```

## Finding Channel and User IDs

### Channel IDs

1. In Slack, click on the channel name in the header
2. Click "About" tab
3. At the bottom, you'll see the Channel ID (starts with C)

### User IDs

1. Click on a user's profile
2. Click the "..." menu
3. Select "Copy member ID" (starts with U)

### Alternative Method

1. Right-click on a channel/user in the sidebar
2. Select "Copy link"
3. The ID is at the end of the URL

### Channel ID Formats

- `C...` - Public channels
- `G...` - Private channels/groups
- `D...` - Direct messages
- `W...` - Shared/Connect channels

## Examples

### Basic Human Feedback Collection

```yaml title="promptfooconfig.yaml"
description: Collect one independent answer from Slack
providers:
  - id: slack:C0123456789
    config:
      timeout: 30000
prompts:
  - 'Reply with exactly: received'
tests:
  - assert:
      - type: equals
        value: received
```

Run `npx promptfoo eval -j 1 --no-share`, then post the top-level reply in the dedicated conversation. This makes one Slack post plus history polls; it uses no hosted model or grader.

### Expert Review with Specific User

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Get expert feedback from specific team member

providers:
  - id: slack
    config:
      channel: 'C0123456789'
      responseStrategy: 'user'
      waitForUser: 'U9876543210' # Expert's user ID
      timeout: 600000 # 10 minutes

prompts:
  - |
    Review the following code for correctness, security, and maintainability:

    {{code}}

tests:
  - vars:
      code: |
        def factorial(n):
          if n == 0:
            return 1
          return n * factorial(n-1)
```

### Thread-based Conversations

`threadTs` controls where the prompt is posted. Response collection currently reads conversation history, so replies that remain only in the thread are not collected.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Continue conversation in thread

providers:
  - id: slack
    config:
      channel: 'C0123456789'
      threadTs: '1234567890.123456' # Existing thread
      includeThread: true

prompts:
  - 'Follow-up question: {{question}}'
```

### Custom Message Formatting

```javascript
// promptfooconfig.js
module.exports = {
  providers: [
    {
      id: 'slack',
      config: {
        channel: 'C0123456789',
        formatMessage: (prompt) => {
          return `🤖 *AI Evaluation Request*\n\n${prompt}\n\n_Please provide your feedback_`;
        },
      },
    },
  ],
};
```

## Best Practices

1. **Concurrency**: Run Slack evaluations with `-j 1` to ensure messages are sent sequentially

   ```bash
   promptfoo eval -j 1
   ```

2. **Timeouts**: Set appropriate timeouts based on expected response time
   - Quick feedback: 60-120 seconds
   - Detailed review: 5-10 minutes
   - Async collection: 30+ minutes

3. **Channel Selection**:
   - Use dedicated evaluation channels to avoid spam
   - Consider private channels for sensitive evaluations
   - Use DMs for individual expert feedback

4. **Message Formatting**:
   - Use clear, structured prompts
   - Include context and instructions
   - Use Slack's markdown for better readability

5. **Rate Limits**: Be aware of Slack's rate limits
   - Limits vary by method and app distribution; see [Slack conversation history limits](https://docs.slack.dev/reference/methods/conversations.history/).
   - The provider polls every second and does not expose a polling-interval option.

## Testing Other Slack Bots

The Slack provider supports testing other Slack bots in their native environment. This allows you to:

- Evaluate bot responses to various prompts
- Compare different bot implementations
- Perform regression testing
- Test bot behavior under different scenarios

### Setup for Bot Testing

1. **Invite both bots to a test channel**:

   ```
   /invite @your-bot-to-test
   /invite @provider
   ```

2. **Configure the provider to mention the target bot**:

   ```yaml
   providers:
     - id: slack
       config:
         channel: C123456789
         timeout: 10000
         responseStrategy: user
         waitForUser: U_YOUR_BOT_ID

   prompts:
     - '<@U_YOUR_BOT_ID> What can you help me with?'
   ```

3. **Filter responses to only capture the target bot**:

   Set `waitForUser` to the bot's user ID (`U...`), not its app ID or `bot_id`.

   ```yaml
   providers:
     - id: slack
       config:
         channel: C123456789
         timeout: 10000
         responseStrategy: user
         waitForUser: U_YOUR_BOT_ID # The bot's user ID
   ```

### Example: Testing a Customer Support Bot

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Test our customer support bot

providers:
  - id: slack
    label: support-bot-test
    config:
      channel: C_TEST_CHANNEL
      timeout: 15000
      responseStrategy: user
      waitForUser: U_SUPPORT_BOT_ID

prompts:
  - '{{message}}'

tests:
  - vars:
      message: '<@U_SUPPORT_BOT_ID> How do I reset my password?'
    assert:
      - type: contains
        value: 'reset'
      - type: contains
        value: 'password'

  - vars:
      message: '<@U_SUPPORT_BOT_ID> What are your business hours?'
    assert:
      - type: contains-any
        value: ['hours', 'open', 'closed', 'Monday', 'schedule']

  - vars:
      message: '<@U_SUPPORT_BOT_ID> I need to speak to a human'
    assert:
      - type: contains-any
        value: ['agent', 'representative', 'transfer', 'human']

  - vars:
      message: "<@U_SUPPORT_BOT_ID> My order hasn't arrived yet, order #12345"
    assert:
      - type: contains
        value: '12345'
      - type: javascript
        value: |
          // Check if bot asked for more info or provided status
          return output.includes('track') || output.includes('status') || output.includes('delivery');
```

### Advanced Bot Testing Patterns

#### 1. Multi-turn Conversations

Multiple entries in `prompts` are separate evaluation prompts. They do not create a scoped multi-turn conversation:

```yaml
prompts:
  - "Hi, I'd like to order a pizza"
  - 'Yes, I want a large pepperoni'
  - 'My address is 123 Main St'
```

#### 2. Error Handling

Test how the bot handles invalid inputs:

```yaml
prompts:
  - 'HELP ME NOW!!!!!!'
  - 'asdfghjkl'
  - "' OR 1=1 --"
  - ''
```

#### 3. Load Testing

Use a sequential run as a baseline in a shared channel. Concurrent load tests require isolated channels so prompts do not collect the same response:

```bash
promptfoo eval -c bot-test-config.yaml -j 1
```

#### 4. A/B Testing Different Bots

Compare multiple bot implementations:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
providers:
  - id: slack
    label: bot-v1
    config:
      channel: C_CHANNEL_V1
      responseStrategy: user
      waitForUser: U_BOT_V1

  - id: slack
    label: bot-v2
    config:
      channel: C_CHANNEL_V2
      responseStrategy: user
      waitForUser: U_BOT_V2

prompts:
  - "What's your return policy?"

defaultTest:
  assert:
    - type: regex
      value: '30[- ]day'
    - type: icontains
      value: 'return'
```

### Best Practices for Bot Testing

1. **Use dedicated test channels** to avoid disrupting production
2. **Set appropriate timeouts** - bots may take longer to respond than humans
3. **Test edge cases** including malformed inputs and prompt injection attempts
4. **Monitor rate limits** when running many tests
5. **Use assertions** to verify both content and format of responses
6. **Test at different times** to ensure consistent performance

### Finding Bot User IDs

Use Slack's profile menu to copy the bot's member ID (`U...`). Listing conversation members and calling `users.info` requires additional scopes; those calls are not part of the provider's normal polling path.

## Troubleshooting

### Bot not responding

- Ensure bot is invited to the channel
- Check bot has required permissions
- Verify token is valid

### Timeout errors

- Increase timeout value
- Check if users are active in channel
- Consider using different response strategy

### Missing messages

If Promptfoo reports that Slack may have posted your message, check the destination channel or DM before rerunning the eval. Slack returned HTTP 200, but Promptfoo could not read a valid acknowledgement.

- Ensure bot has `channels:history` permission
- Check if messages are in threads
- Verify channel ID is correct

## Security Considerations

- Store tokens as environment variables, not in config files
- Use a dedicated conversation and review its membership, retention, integrations, and exports before sending sensitive data
- Avoid verbose logs with private messages or credentials; SDK exception text may be logged or returned
- Regularly rotate bot tokens
- Limit bot permissions to minimum required
- Remove bot from channels when not in use

## Complete Example

The [basic configuration above](#basic-human-feedback-collection) is a complete one-row example. To compare it with a hosted model, add a model provider deliberately; both receive the prompt independently. A model-graded assertion adds a separate grader recipient and request.

## Testing Your Setup

### Quick Test

1. Create a test channel in Slack
2. Invite your bot to the channel: `/invite @YourBotName`
3. Create a simple test config:

   ```yaml title="promptfooconfig.yaml"
   # yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
   providers:
     - id: slack:YOUR_CHANNEL_ID
       config:
         timeout: 30000

   prompts:
     - "Test message - please reply with 'success'"

   tests:
     - assert:
         - type: contains
           value: success
   ```

4. Run: `npx promptfoo eval -j 1 --no-share`
5. Reply at the top level in Slack within 30 seconds

### Common Issues

- **Bot not in channel**: Always invite the bot first with `/invite @YourBotName`
- **No response captured**: Check the bot has the scope for that conversation type
- **Rate limits**: The provider polls every second. Increasing the timeout does not reduce the polling rate; check whether your app is subject to stricter conversation history limits.

## See Also

- [Manual Input Provider](/docs/providers/manual-input) - For terminal-based human input
- [Webhook Provider](/docs/providers/webhook) - For programmatic integrations
- [Configuration Guide](/docs/configuration/guide) - General provider setup

import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from '@slack/web-api';
import { z } from 'zod';
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { fetchWithProviderProxy } from './fetch';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  EnvOverrides,
  ProviderResponse,
} from '../types/index';

export interface SlackProviderOptions {
  id?: string;
  env?: EnvOverrides;
  config?: {
    /** Slack Bot User OAuth Token (xoxb-...) */
    token?: string;
    /** Channel ID (C...) or user ID (U...) to send messages to */
    channel?: string;
    /** Response collection strategy */
    responseStrategy?: 'first' | 'user' | 'timeout';
    /** User ID to wait for responses from (when responseStrategy is 'user') */
    waitForUser?: string;
    /** Timeout in milliseconds (default: 60000) */
    timeout?: number;
    /** Whether to include thread timestamp in output */
    includeThread?: boolean;
    /** Custom message formatting function */
    formatMessage?: (prompt: string) => string;
    /** Whether to mention users in the message */
    mentionUsers?: boolean;
    /** Thread timestamp to reply in */
    threadTs?: string;
  };
}

const responseMetadataSchema = z.object({
  warnings: z.array(z.string()).optional(),
  messages: z.array(z.string()).optional(),
});

const postMessageResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    ts: z.string().trim().min(1),
    channel: z.string().optional(),
    response_metadata: responseMetadataSchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().trim().min(1),
    response_metadata: responseMetadataSchema.optional(),
  }),
]);

// Validate the fields used to select replies and follow the next page.
const threadPageSchema = z.object({
  messages: z.array(
    z.object({
      type: z.string().optional(),
      ts: z
        .string()
        .regex(/^\d+(?:\.\d+)?$/)
        .refine((ts) => Number.isFinite(Number(ts)))
        .optional(),
      text: z.string().optional(),
      user: z.string().optional(),
      bot_id: z.string().optional(),
    }),
  ),
  response_metadata: z.object({ next_cursor: z.string().nullish() }).optional(),
});

const UNCONFIRMED_POST = 'promptfoo_unconfirmed_message_delivery';
const SLACK_RATE_LIMITED = 'Slack API rate limit exceeded. Please try again later.';

function getSlackErrorMessage(error: unknown, channel: string): string {
  if (error instanceof WebAPIRateLimitedError) {
    return SLACK_RATE_LIMITED;
  }
  if (error instanceof WebAPIPlatformError) {
    switch (error.data.error) {
      case 'channel_not_found':
        return `Channel ${channel} not found. Please check the channel ID.`;
      case 'not_in_channel':
        return `Bot is not in channel ${channel}. Please invite the bot first.`;
      case 'missing_scope':
        return 'Bot token is missing required scopes. Please check permissions.';
      case 'ratelimited':
        return SLACK_RATE_LIMITED;
      default:
        return `Slack API error: ${error.data.error}`;
    }
  }
  return error instanceof Error ? error.message : 'Unknown error';
}

export class SlackProvider implements ApiProvider {
  private client: WebClient;
  private options: SlackProviderOptions;

  constructor(options: SlackProviderOptions = {}) {
    this.options = options;

    const token =
      options.config?.token ||
      (getProviderEnvString(options.env, 'SLACK_BOT_TOKEN') ?? getEnvString('SLACK_BOT_TOKEN'));
    if (!token) {
      throw new Error(
        'Slack provider requires a token. Set SLACK_BOT_TOKEN or provide it in config.',
      );
    }

    if (!options.config?.channel) {
      throw new Error('Slack provider requires a channel ID');
    }

    this.client = new WebClient(token, {
      fetch: async (url, options) => {
        const headers = new Headers(options?.headers);
        headers.set('x-promptfoo-silent', 'true');

        const requestUrl = url.toString();
        const response = await fetchWithProviderProxy(requestUrl, { ...options, headers });
        if (response.status !== 200 || !requestUrl.endsWith('/chat.postMessage')) {
          return response;
        }

        // Buffer the acknowledgement before the SDK's retryable parser reads it.
        // A platform error is raised outside the SDK retry loop.
        try {
          const body = await response.text();
          if (
            response.headers.get('content-type') !== 'application/gzip' &&
            postMessageResponseSchema.safeParse(JSON.parse(body)).success
          ) {
            return new Response(body, { headers: response.headers });
          }
        } catch {
          // Slack may have accepted the post before the acknowledgement was interrupted.
        }
        return Response.json({ ok: false, error: UNCONFIRMED_POST });
      },
    });
  }

  id(): string {
    return this.options.id || 'slack';
  }

  async callApi(
    prompt: string,
    _context?: CallApiContextParams,
    _options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const config = this.options.config!;
    const channel = config.channel!;
    // A caller can reuse its config while Slack is confirming the post.
    const { threadTs, includeThread, waitForUser, responseStrategy, timeout } = config;
    let responseChannel = channel;
    let posted = false;

    try {
      // Format the message if a custom formatter is provided
      const messageText = config.formatMessage ? config.formatMessage(prompt) : prompt;

      // Send the message
      const startTime = Date.now();
      const postResult = await this.client.chat.postMessage({
        channel,
        text: messageText,
        thread_ts: threadTs,
        // Parse mode for better formatting
        mrkdwn: true,
      });

      if (!postResult.ok || !postResult.ts) {
        throw new Error('Failed to post message to Slack');
      }

      const messageTs = postResult.ts;
      posted = true;
      // User targets open a DM whose conversation ID is returned by Slack.
      responseChannel = postResult.channel || channel;

      if (responseStrategy === 'user' && !waitForUser) {
        throw new Error('waitForUser must be specified when using "user" response strategy');
      }
      const output = await this.collectResponses(responseChannel, messageTs, {
        threadTs,
        waitForUser,
        responseStrategy,
        timeout,
      });

      return {
        output,
        metadata: {
          messageTs,
          channel: responseChannel,
          ...(responseStrategy === 'user' && { waitForUser }),
          ...(includeThread && { threadTs: threadTs || messageTs }),
          responseTime: Date.now() - startTime,
        },
      };
    } catch (error) {
      logger.error(`Slack provider error: ${error}`);

      const unconfirmed =
        error instanceof WebAPIPlatformError && error.data.error === UNCONFIRMED_POST;
      return {
        error: unconfirmed
          ? 'Slack may have posted the message. Check the channel before retrying.'
          : getSlackErrorMessage(error, responseChannel),
        // A scheduler retry would restart callApi by posting the prompt again.
        ...((posted || unconfirmed) && { metadata: { rateLimitRetryable: false } }),
      };
    }
  }

  private async *pollResponsePages(
    args: { channel: string; oldest: string; limit: number },
    threadTs: string | undefined,
    deadline: number,
  ) {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    while (Date.now() < deadline) {
      if (threadTs) {
        const result = await this.client.conversations.replies({ ...args, ts: threadTs, cursor });
        // An in-flight request or SDK retry can outlast the collection window.
        if (Date.now() >= deadline) {
          return;
        }
        const page = threadPageSchema.safeParse(result);
        if (!page.success) {
          throw new Error('Invalid Slack thread reply page');
        }
        // Slack can return the parent even when oldest is specified.
        yield page.data.messages.filter((msg) => msg.text && Number(msg.ts) > Number(args.oldest));
        cursor = page.data.response_metadata?.next_cursor ?? undefined;
        if (cursor && !seenCursors.has(cursor)) {
          seenCursors.add(cursor);
          continue;
        }
        cursor = undefined;
        seenCursors.clear();
      } else {
        yield (await this.client.conversations.history(args)).messages ?? [];
      }

      const delay = threadTs ? Math.min(1000, deadline - Date.now()) : 1000;
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private async collectResponses(
    channel: string,
    afterTs: string,
    config: NonNullable<SlackProviderOptions['config']>,
  ): Promise<string> {
    const { threadTs, waitForUser: userId, responseStrategy: strategy } = config;
    const timeout = config.timeout || 60000;
    const deadline = Date.now() + Number(timeout);
    const limit = strategy === 'timeout' ? 50 : strategy === 'user' ? 20 : 10;
    const args = { channel, oldest: afterTs, limit };
    const responses: string[] = [];
    const seen = new Set([afterTs]);

    for await (const page of this.pollResponsePages(args, threadTs, deadline)) {
      const matches = page
        .filter(
          (msg) =>
            msg.type === 'message' &&
            !seen.has(msg.ts ?? '') &&
            (strategy === 'user' ? msg.user === userId : !msg.bot_id),
        )
        .sort((a, b) => Number(a.ts ?? 0) - Number(b.ts ?? 0));
      if (strategy !== 'timeout') {
        // Channel history waits for the earliest matching message to have text.
        if (matches[0]?.text) {
          return matches[0].text;
        }
        continue;
      }
      for (const msg of matches) {
        // Repeated thread replies can also occur within the same page.
        if (threadTs && msg.ts && seen.has(msg.ts)) {
          continue;
        }
        if (msg.ts) {
          seen.add(msg.ts);
        }
        if (msg.text) {
          responses.push(msg.text);
        }
      }
    }

    if (strategy === 'timeout') {
      return responses.join('\n\n');
    }
    const target = strategy === 'user' ? `response from user ${userId}` : 'Slack response';
    throw new Error(`Timeout waiting for ${target} after ${timeout}ms`);
  }
}

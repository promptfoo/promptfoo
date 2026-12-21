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

interface SlackMessage {
  type: string;
  user?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  bot_id?: string;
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
    const timeout = config.timeout || 60000;
    const responseStrategy = config.responseStrategy || 'first';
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
        thread_ts: config.threadTs,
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

      // Handle different response collection strategies
      let responseText: string;
      const responseMetadata: Record<string, any> = {
        messageTs,
        channel: responseChannel,
      };

      switch (responseStrategy) {
        case 'timeout':
          // Just wait for the timeout and collect all responses
          responseText = await this.collectResponsesUntilTimeout(
            responseChannel,
            messageTs,
            timeout,
          );
          break;

        case 'user':
          if (!config.waitForUser) {
            throw new Error('waitForUser must be specified when using "user" response strategy');
          }
          responseText = await this.waitForUserResponse(
            responseChannel,
            messageTs,
            config.waitForUser,
            timeout,
          );
          responseMetadata.waitForUser = config.waitForUser;
          break;

        case 'first':
        default:
          responseText = await this.waitForFirstResponse(responseChannel, messageTs, timeout);
          break;
      }

      if (config.includeThread) {
        responseMetadata.threadTs = messageTs;
      }

      // Calculate response time
      responseMetadata.responseTime = Date.now() - startTime;

      return {
        output: responseText,
        metadata: responseMetadata,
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

  private async waitForFirstResponse(
    channel: string,
    afterTs: string,
    timeout: number,
  ): Promise<string> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      try {
        // Get conversation history
        const result = await this.client.conversations.history({
          channel,
          oldest: afterTs,
          limit: 10,
        });

        if (result.messages && result.messages.length > 0) {
          // Find first non-bot message after our message
          const response = (result.messages as unknown as SlackMessage[])
            .filter((msg) => msg.ts !== afterTs && msg.type === 'message' && !msg.bot_id)
            .sort((a, b) => parseFloat(a.ts || '0') - parseFloat(b.ts || '0'))[0];

          if (response && response.text) {
            return response.text;
          }
        }

        // Wait before polling again
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (error) {
        logger.error(`Error fetching Slack messages: ${error}`);
        throw error;
      }
    }

    throw new Error(`Timeout waiting for Slack response after ${timeout}ms`);
  }

  private async waitForUserResponse(
    channel: string,
    afterTs: string,
    userId: string,
    timeout: number,
  ): Promise<string> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      try {
        const result = await this.client.conversations.history({
          channel,
          oldest: afterTs,
          limit: 20,
        });

        if (result.messages && result.messages.length > 0) {
          const response = (result.messages as unknown as SlackMessage[])
            .filter((msg) => msg.ts !== afterTs && msg.type === 'message' && msg.user === userId)
            .sort((a, b) => parseFloat(a.ts || '0') - parseFloat(b.ts || '0'))[0];

          if (response && response.text) {
            return response.text;
          }
        }

        await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (error) {
        logger.error(`Error fetching Slack messages: ${error}`);
        throw error;
      }
    }

    throw new Error(`Timeout waiting for response from user ${userId} after ${timeout}ms`);
  }

  private async collectResponsesUntilTimeout(
    channel: string,
    afterTs: string,
    timeout: number,
  ): Promise<string> {
    const startTime = Date.now();
    const responses: string[] = [];
    const seenTimestamps = new Set<string>([afterTs]);

    while (Date.now() - startTime < timeout) {
      try {
        const result = await this.client.conversations.history({
          channel,
          oldest: afterTs,
          limit: 50,
        });

        if (result.messages && result.messages.length > 0) {
          const newResponses = (result.messages as unknown as SlackMessage[])
            .filter(
              (msg) => !seenTimestamps.has(msg.ts || '') && msg.type === 'message' && !msg.bot_id,
            )
            .sort((a, b) => parseFloat(a.ts || '0') - parseFloat(b.ts || '0'));

          newResponses.forEach((msg) => {
            if (msg.ts) {
              seenTimestamps.add(msg.ts);
            }
            if (msg.text) {
              responses.push(msg.text);
            }
          });
        }

        await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (error) {
        logger.error(`Error fetching Slack messages: ${error}`);
        throw error;
      }
    }

    return responses.join('\n\n');
  }
}

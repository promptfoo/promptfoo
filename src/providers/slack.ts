import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from '@slack/web-api';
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
  type?: string;
  user?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  bot_id?: string;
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
      fetch: (url, options) => {
        const headers = new Headers(options?.headers);
        headers.set('x-promptfoo-silent', 'true');

        return fetchWithProviderProxy(url.toString(), { ...options, headers });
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
      // User targets open a DM whose conversation ID is returned by Slack.
      responseChannel = postResult.channel || channel;

      // Handle different response collection strategies
      const responseMetadata: Record<string, any> = {
        messageTs,
        channel: responseChannel,
      };

      if (responseStrategy === 'user') {
        if (!config.waitForUser) {
          throw new Error('waitForUser must be specified when using "user" response strategy');
        }
        responseMetadata.waitForUser = config.waitForUser;
      }
      const responseText = await this.collectResponses(
        responseChannel,
        messageTs,
        timeout,
        responseStrategy,
      );

      if (config.includeThread) {
        responseMetadata.threadTs = config.threadTs || messageTs;
      }

      // Calculate response time
      responseMetadata.responseTime = Date.now() - startTime;

      return {
        output: responseText,
        metadata: responseMetadata,
      };
    } catch (error) {
      logger.error(`Slack provider error: ${error}`);

      if (error instanceof WebAPIRateLimitedError) {
        return { error: 'Slack API rate limit exceeded. Please try again later.' };
      }

      // Handle specific Slack API errors
      if (error instanceof WebAPIPlatformError) {
        const slackError = error.data.error;
        switch (slackError) {
          case 'channel_not_found':
            return { error: `Channel ${responseChannel} not found. Please check the channel ID.` };
          case 'not_in_channel':
            return {
              error: `Bot is not in channel ${responseChannel}. Please invite the bot first.`,
            };
          case 'missing_scope':
            return { error: 'Bot token is missing required scopes. Please check permissions.' };
          case 'ratelimited':
            return { error: 'Slack API rate limit exceeded. Please try again later.' };
          default:
            return { error: `Slack API error: ${slackError}` };
        }
      }

      return {
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private async getResponses(
    channel: string,
    afterTs: string,
    limit: number,
  ): Promise<SlackMessage[]> {
    const args = { channel, oldest: afterTs, limit };
    const ts = this.options.config?.threadTs;
    if (!ts) {
      return (await this.client.conversations.history(args)).messages ?? [];
    }

    const replies: SlackMessage[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.client.conversations.replies({ ...args, ts, cursor });
      // Slack may include the thread parent even with an oldest timestamp.
      replies.push(...(page.messages ?? []).filter((msg) => Number(msg.ts) > Number(afterTs)));
      cursor = page.response_metadata?.next_cursor;
      if (!cursor || seenCursors.has(cursor)) {
        break;
      }
      seenCursors.add(cursor);
    } while (cursor);
    return replies;
  }

  private async collectResponses(
    channel: string,
    afterTs: string,
    timeout: number,
    strategy: 'first' | 'user' | 'timeout',
  ): Promise<string> {
    const userId = this.options.config?.waitForUser;
    const limit = { first: 10, user: 20, timeout: 50 }[strategy];
    const startTime = Date.now();
    const responses: string[] = [];
    const seen = new Set([afterTs]);

    while (Date.now() - startTime < timeout) {
      const messages = await this.getResponses(channel, afterTs, limit);
      messages.sort((a, b) => Number(a.ts ?? 0) - Number(b.ts ?? 0));
      for (const msg of messages) {
        if (msg.type !== 'message' || !msg.text || seen.has(msg.ts ?? '')) {
          continue;
        }
        if (strategy === 'user' ? msg.user !== userId : msg.bot_id) {
          continue;
        }
        if (strategy !== 'timeout') {
          return msg.text;
        }
        if (msg.ts) {
          seen.add(msg.ts);
        }
        responses.push(msg.text);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    if (strategy === 'timeout') {
      return responses.join('\n\n');
    }
    const target = strategy === 'user' ? `response from user ${userId}` : 'Slack response';
    throw new Error(`Timeout waiting for ${target} after ${timeout}ms`);
  }
}

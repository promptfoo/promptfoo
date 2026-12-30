import { EventEmitter } from 'events';
import { createInterface } from 'readline';
import { PassThrough } from 'stream';

import { expect, vi } from 'vitest';

export async function waitForMessage(
  server: { messages: () => any[] },
  predicate: (message: any) => boolean,
): Promise<any> {
  // A positive polling interval advances Vitest's fake clock past pending RPC deadlines.
  return vi.waitUntil(() => server.messages().find(predicate), { interval: 0 });
}

export interface MockAppServer {
  proc: any;
  stdout: PassThrough;
  stderr: PassThrough;
  send: (message: unknown) => void;
  messages: () => any[];
  requests: (method: string) => any[];
  next: (method: string) => Promise<any>;
}

export function createMockAppServer(
  options: {
    configReadResult?: unknown;
    configReadError?: unknown;
    autoReplyThread?: string;
    threadEnvironments?: unknown;
    threadStartIds?: string[];
    autoReplyTurn?: string;
    autoReplyText?: string;
    holdTurn?: boolean;
  } = {},
): MockAppServer {
  const proc = new EventEmitter() as any;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const send = (message: unknown) => {
    stdout.write(JSON.stringify(message) + '\n');
  };
  const messages: any[] = [];
  const requests = (method: string) => messages.filter((message) => message.method === method);
  const nextIndex = new Map<string, number>();

  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = vi.fn((signal?: NodeJS.Signals) => {
    proc.killed = true;
    proc.exitCode = 0;
    proc.emit('exit', 0, signal ?? null);
    return true;
  });

  createInterface({ input: stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    messages.push(message);
    if (message.method === 'config/read') {
      queueMicrotask(() => {
        send(
          options.configReadError
            ? { id: message.id, error: options.configReadError }
            : { id: message.id, result: options.configReadResult ?? { config: {} } },
        );
      });
    } else if (options.autoReplyThread && message.method && message.id !== undefined) {
      queueMicrotask(() => {
        const threadId =
          message.params?.threadId ??
          (message.method === 'thread/start' ? options.threadStartIds?.shift() : undefined) ??
          options.autoReplyThread;
        const turn = {
          id: options.autoReplyTurn ?? 'turn_mock',
          status: 'completed',
          items: [],
          error: null,
        };
        const result =
          message.method === 'turn/start'
            ? { turn: { ...turn, status: 'inProgress' } }
            : ['thread/start', 'thread/resume'].includes(message.method)
              ? { thread: { id: threadId, environments: options.threadEnvironments } }
              : {};
        send({ id: message.id, result });
        if (message.method === 'turn/start' && !options.holdTurn) {
          if (options.autoReplyText !== undefined) {
            send({
              method: 'item/agentMessage/delta',
              params: { threadId, turnId: turn.id, itemId: 'answer', delta: options.autoReplyText },
            });
          }
          send({ method: 'turn/completed', params: { threadId, turn } });
        }
      });
    }
  });
  stdin.end = vi.fn(() => {
    queueMicrotask(() => {
      if (!proc.killed && proc.exitCode === null) {
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
      }
    });
    return stdin;
  }) as any;

  return {
    proc,
    stdout,
    stderr,
    send,
    messages: () => messages,
    requests,
    next(method) {
      const index = nextIndex.get(method) ?? 0;
      nextIndex.set(method, index + 1);
      return vi.waitFor(
        () => {
          const request = requests(method)[index];
          expect(request, `Missing ${method} request ${index + 1}`).toBeDefined();
          return request;
        },
        { interval: 0 },
      );
    },
  };
}

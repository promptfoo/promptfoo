import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import type { SpawnOptions } from 'node:child_process';

import { Codex } from '@openai/codex-sdk';
import { onTestFinished, vi } from 'vitest';
import * as esm from '../../../src/esm';
import { createDeferred } from '../../util/utils';
import type { ThreadEvent, ThreadItem, Usage } from '@openai/codex-sdk';

export type CliEvent = ThreadEvent | { type: 'turn.completed'; usage: Partial<Usage> };
type CliOutput = Iterable<CliEvent> | AsyncIterable<CliEvent>;
interface CliRequest {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  input: string;
  schema?: unknown;
  signal?: AbortSignal;
}

export function flags(args: string[], flag: string) {
  return args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
}

// Codex applies the last --config assignment to each key.
export function effectiveConfig(args: string[]) {
  const settings = new Map<string, string>();
  for (const assignment of flags(args, '--config')) {
    settings.set(assignment.split('=', 1)[0], assignment);
  }
  return Array.from(settings.values());
}

export function answer(
  text = 'Response',
  usage?: Partial<Usage>,
  items: ThreadItem[] = [],
): CliEvent[] {
  return [
    ...items.map((item) => ({ type: 'item.completed' as const, item })),
    { type: 'item.completed', item: { type: 'agent_message', id: 'reply', text } },
    ...(usage ? [{ type: 'turn.completed' as const, usage }] : []),
  ];
}

export function interceptSpawn(
  launch: (executable: string, args: string[], options: SpawnOptions) => unknown,
) {
  const spawn = vi
    .spyOn(childProcess, 'spawn')
    .mockImplementation(launch as unknown as typeof childProcess.spawn);
  // The installed SDK imports the named spawn export.
  syncBuiltinESMExports();
  onTestFinished(() => {
    spawn.mockRestore();
    syncBuiltinESMExports();
  });
}

export function createCodexCli() {
  const requests: CliRequest[] = [];
  const reply = vi.fn<(request: CliRequest) => CliOutput | Promise<CliOutput>>();
  // The installed SDK writes the prompt to stdin and reads one JSON event per line.
  function spawnCli(executable: string, args: string[], options: SpawnOptions) {
    const schema = flags(args, '--output-schema')[0];
    const request = {
      executable,
      args,
      input: '',
      env: options.env ?? process.env,
      signal: options.signal,
      schema: schema && JSON.parse(fs.readFileSync(schema, 'utf8')),
    };
    requests.push(request);
    const threadId = flags(args, 'resume')[0] ?? 'thread-' + requests.length;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: () => true,
    });
    child.stdin.on('data', (chunk) => {
      request.input += chunk;
    });
    child.stdin.on('finish', async () => {
      child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');
      try {
        for await (const event of await reply(request)) {
          child.stdout.write(JSON.stringify(event) + '\n');
        }
      } catch (error) {
        child.emit('error', error);
      } finally {
        child.stdout.end();
        child.emit('exit', 0);
      }
    });
    return child;
  }

  function holdReply(text = 'Response') {
    const gate = createDeferred<void>();
    const started = createDeferred<void>();
    reply.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return answer(text);
    });
    return { started: started.promise, resolve: gate.resolve };
  }

  function install() {
    requests.length = 0;
    reply.mockReset().mockImplementation(() => answer());
    interceptSpawn(spawnCli);
  }
  return { install, requests, reply, holdReply };
}

// The installed SDK does not currently expose an async destructor.
export function holdCodexDestruction() {
  const destruction = createDeferred<void>();
  const destroy = vi.fn<() => Promise<void> | undefined>().mockReturnValueOnce(destruction.promise);
  class DisposableCodex extends Codex {
    destroy = destroy;
  }
  vi.spyOn(esm, 'importModule').mockResolvedValue({ Codex: DisposableCodex });
  return { destroy, resolve: destruction.resolve };
}

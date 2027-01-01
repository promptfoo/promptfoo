import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

import { vi } from 'vitest';

type Server = {
  env: NodeJS.ProcessEnv;
  origin: string;
  kill: ReturnType<typeof vi.fn>;
};

type LegacyPart = {
  type: string;
  text?: string;
  tool?: string;
  callID?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    output?: string;
    error?: string;
    metadata?: Record<string, unknown>;
  };
};

type LegacyPromptResponse = {
  info?: {
    id?: string;
    parentID?: string;
    tokens?: unknown;
    cost?: number;
    structured?: unknown;
  };
  parts?: LegacyPart[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toV2Part(part: LegacyPart) {
  if (part.type === 'tool') {
    return {
      type: 'tool',
      ...(part.callID ? { id: part.callID } : {}),
      name: part.tool,
      state: {
        ...(part.state?.status ? { status: part.state.status } : {}),
        ...(part.state?.input ? { input: part.state.input } : {}),
        ...(part.state?.output ? { output: part.state.output } : {}),
        ...(part.state?.error ? { error: part.state.error } : {}),
        ...(part.state?.metadata ? { metadata: part.state.metadata } : {}),
      },
    };
  }
  return {
    type: part.type,
    ...(part.text === undefined ? {} : { text: part.text }),
  };
}

function legacyAssistantToV2(response: LegacyPromptResponse, created: number) {
  return {
    id: response.info?.id ?? 'answer',
    type: 'assistant',
    time: { created },
    content: (response.parts ?? []).map(toV2Part),
    ...(response.info?.tokens === undefined ? {} : { tokens: response.info.tokens }),
    ...(response.info?.cost === undefined ? {} : { cost: response.info.cost }),
    ...(response.info?.structured === undefined ? {} : { structured: response.info.structured }),
  };
}

function legacyHistoryItemToV2(item: unknown, index: number) {
  if (!isRecord(item) || 'type' in item) {
    return item;
  }
  const info = isRecord(item.info) ? item.info : {};
  const parts = Array.isArray(item.parts) ? (item.parts as LegacyPart[]) : undefined;
  const id = typeof info.id === 'string' ? info.id : `msg-${index}`;
  if (parts) {
    return legacyAssistantToV2({ info: info as LegacyPromptResponse['info'], parts }, index + 1);
  }
  return { id, type: 'user', time: { created: index + 1 }, text: '' };
}

// Run the installed SDK client and owned launcher up to their HTTP and process boundaries.
export function interceptOpenCode() {
  const servers: Server[] = [];
  const startup = vi.fn<() => Promise<void>>(async () => {});
  vi.spyOn(childProcess, 'spawn').mockImplementation(((_command, _args, options: SpawnOptions) => {
    const origin = `http://127.0.0.1:${45001 + servers.length}`;
    const kill = vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
      if (child.exitCode === null && child.signalCode === null) {
        child.signalCode = signal;
        queueMicrotask(() => {
          child.emit('exit', null, signal);
          child.emit('close', null, signal);
        });
      }
      return true;
    });
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null as NodeJS.Signals | null,
      kill,
    });
    servers.push({ origin, env: { ...options.env }, kill });
    void startup().then(
      () => child.stdout.write(`opencode server listening on ${origin}\n`),
      (error) => child.emit('error', error),
    );
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);

  type Incoming = {
    url: URL;
    body: Record<string, unknown>;
    headers: Headers;
    signal: AbortSignal;
  };
  type Handler = (incoming: Incoming) => unknown;
  let nextSession = 0;
  let nextAdmittedSeq = 0;
  let clock = 1;
  const pendingAssistant = new Map<string, unknown>();
  const pendingPromptText = new Map<string, string>();

  const create = vi.fn<Handler>(() => ({ id: `session-${++nextSession}` }));
  const prompt = vi.fn<Handler>(() => ({
    info: { parentID: 'user', id: 'answer' },
    parts: [{ type: 'text', text: 'ok' }],
  }));
  const wait = vi.fn<Handler>(() => new Response(null, { status: 204 }));
  const history = vi.fn<Handler>(() => []);
  const remove = vi.fn<Handler>(() => true);
  const abort = vi.fn<Handler>(() => true);
  const modelList = vi.fn<Handler>(() => [
    { id: 'new', providerID: 'openai' },
    { id: 'old', providerID: 'openai' },
    { id: 'reviewer', providerID: 'openai' },
    { id: 'claude-sonnet-5', providerID: 'anthropic' },
  ]);
  const requests: Incoming[] = [];

  const legacyEndpoints = new Map([
    ['POST /session', create],
    ['POST /session/:id/message', prompt],
    ['GET /session/:id/message', history],
    ['DELETE /session/:id', remove],
    ['POST /session/:id/abort', abort],
  ]);

  const v2SessionID = (url: URL) =>
    url.pathname.match(/^\/api\/session\/([^/]+)/)?.[1] ?? 'session-1';

  const v2Prompt = vi.fn<Handler>(async (incoming) => {
    const sessionID = v2SessionID(incoming.url);
    const result = await prompt(incoming);
    if (result instanceof Response) {
      return result;
    }
    if (isRecord(result) && 'admittedSeq' in result) {
      return Response.json({ data: result });
    }
    pendingAssistant.set(sessionID, legacyAssistantToV2(result as LegacyPromptResponse, ++clock));
    const promptInput = isRecord(incoming.body.prompt) ? incoming.body.prompt : {};
    const text = typeof promptInput.text === 'string' ? promptInput.text : '';
    pendingPromptText.set(sessionID, text);
    return Response.json({
      data: {
        admittedSeq: ++nextAdmittedSeq,
        id: 'user',
        sessionID,
        prompt: promptInput,
        delivery: 'steer',
        timeCreated: clock,
      },
    });
  });

  const v2History = vi.fn<Handler>(async (incoming) => {
    const sessionID = v2SessionID(incoming.url);
    const result = await history(incoming);
    if (result instanceof Response) {
      return result;
    }
    if (Array.isArray(result) && result.length > 0) {
      return Response.json({
        data: result.map((item, index) => legacyHistoryItemToV2(item, index)),
        cursor: {},
      });
    }
    const assistant = pendingAssistant.get(sessionID);
    if (!assistant) {
      return Response.json({ data: [], cursor: {} });
    }
    return Response.json({
      data: [
        {
          id: 'user',
          type: 'user',
          text: pendingPromptText.get(sessionID) ?? '',
          time: { created: clock - 1 },
        },
        assistant,
      ],
      cursor: {},
    });
  });

  const v2Create = vi.fn<Handler>(async (incoming) => {
    const result = await create(incoming);
    if (result instanceof Response) {
      return result;
    }
    const session = isRecord(result) ? result : {};
    if (typeof session.id === 'string') {
      pendingAssistant.delete(session.id);
    }
    return Response.json({ data: result });
  });

  const v2Remove = vi.fn<Handler>(async (incoming) => {
    const result = await remove(incoming);
    if (result instanceof Response) {
      return result;
    }
    return new Response(null, { status: 204 });
  });

  const v2Interrupt = vi.fn<Handler>(async (incoming) => {
    const result = await abort(incoming);
    if (result instanceof Response) {
      return result;
    }
    return new Response(null, { status: 204 });
  });

  const v2ModelList = vi.fn<Handler>(async (incoming) => {
    const result = await modelList(incoming);
    if (result instanceof Response) {
      return result;
    }
    const directory = incoming.url.searchParams.get('location[directory]') ?? process.cwd();
    return Response.json({ location: { directory }, data: result });
  });

  const waitV2 = vi.fn<Handler>(async (incoming) => {
    const result = await wait(incoming);
    if (result instanceof Response) {
      return result;
    }
    return new Response(null, { status: 204 });
  });

  const v2Endpoints = new Map<string, Handler>([
    ['POST /api/session', v2Create],
    ['POST /api/session/:id/prompt', v2Prompt],
    ['POST /api/session/:id/wait', waitV2],
    ['GET /api/session/:id/message', v2History],
    ['DELETE /api/session/:id', v2Remove],
    ['POST /api/session/:id/interrupt', v2Interrupt],
    ['GET /api/model', v2ModelList],
  ]);

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, options?: RequestInit) => {
    const request = new Request(input, options);
    const { headers, signal } = request;
    const url = new URL(request.url);
    const body = request.body ? await request.json() : {};
    const incoming = { url, headers, body, signal };
    requests.push(incoming);
    if (url.pathname.startsWith('/api/session')) {
      const path = url.pathname.replace(/^\/api\/session\/[^/]+/, '/api/session/:id');
      const handle = v2Endpoints.get(`${request.method} ${path}`);
      if (!handle) {
        throw new Error(`Unexpected OpenCode request: ${request.method} ${url.pathname}`);
      }
      const data = await handle(incoming);
      return data instanceof Response ? data : Response.json(data);
    }
    if (url.pathname === '/api/model') {
      const handle = v2Endpoints.get(`${request.method} /api/model`);
      if (!handle) {
        throw new Error(`Unexpected OpenCode request: ${request.method} ${url.pathname}`);
      }
      const data = await handle(incoming);
      return data instanceof Response ? data : Response.json(data);
    }
    const path = url.pathname.replace(/^\/session\/[^/]+/, '/session/:id');
    const handle = legacyEndpoints.get(`${request.method} ${path}`);
    if (!handle) {
      throw new Error(`Unexpected OpenCode request: ${request.method} ${url.pathname}`);
    }
    const data = await handle(incoming);
    return data instanceof Response ? data : Response.json(data);
  });

  return {
    servers,
    startup,
    requests,
    create,
    prompt,
    wait,
    history,
    remove,
    abort,
    modelList,
  };
}

import dns from 'node:dns/promises';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { createConnection, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { AddressInfo, Socket } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { dereferenceConfig } from '../../../src/util/config/load';
import { loadTestsFromGlob } from '../../../src/util/testCaseReader';
import { createDeferred } from '../utils';

import type { UnifiedConfig } from '../../../src/types/index';

async function prompts(refs: string[], definitions?: object) {
  const config = { definitions, prompts: refs.map(($ref) => ({ $ref })), providers: ['echo'] };
  return (await dereferenceConfig(config as unknown as UnifiedConfig)).prompts;
}

it('keeps literal percent escapes distinct from decoded pointer keys', async () => {
  const definitions = { '%41': 'literal percent', A: 'letter', 'a/b': 'slash' };
  expect(
    await prompts(['#/definitions/%2541', '#/definitions/A', '#/definitions/a~1b'], definitions),
  ).toEqual(['literal percent', 'letter', 'slash']);
});

it('resolves own properties and rejects inherited properties on the same object', async () => {
  const definitions = Object.assign(Object.create({ inherited: 'wrong' }), { own: 'own prompt' });
  expect(await prompts(['#/definitions/own'], definitions)).toEqual(['own prompt']);
  await expect(prompts(['#/definitions/inherited'], definitions)).rejects.toMatchObject({
    code: 'EMISSINGPOINTER',
  });
});

const publicIp = '93.184.216.34';
const local = { address: '127.0.0.1', family: 4 };
const blocked = () => {
  throw new Error('Unexpected outbound request');
};

function dnsAnswer(value: string) {
  return value.split(',').map((address) => ({ address, family: isIP(address) }));
}
beforeEach(() => {
  vi.spyOn(dns, 'lookup').mockResolvedValue(dnsAnswer(publicIp) as never);
  vi.spyOn(http.Agent.prototype, 'createConnection').mockImplementation(blocked);
  vi.spyOn(https.Agent.prototype, 'createConnection').mockImplementation(blocked);
  vi.stubGlobal('fetch', vi.fn(blocked));
  syncBuiltinESMExports();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  syncBuiltinESMExports();
});

async function serve(handler: http.RequestListener, substitutedHost?: string) {
  const server = http.createServer(handler);
  const sockets: Socket[] = [];
  server.on('connection', (socket) => sockets.push(socket));
  server.listen(0, local.address);
  await once(server, 'listening');
  onTestFinished(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
    await once(server, 'close');
  });

  const { port } = server.address() as AddressInfo;
  const host = 'schemas.example.com:' + port;
  const pins: { address: string; family?: number }[][] = [];
  // Let Node request a socket address from the real pinned lookup. Route
  // its answer to our local fixture after recording what would go on the wire.
  vi.mocked(http.Agent.prototype.createConnection).mockImplementation((options) => {
    const lookup = options.lookup;
    if (!lookup || options.host !== 'schemas.example.com' || Number(options.port) !== port) {
      return blocked();
    }
    return createConnection({
      port,
      host: options.host,
      lookup(name, settings, done) {
        lookup(substitutedHost ?? name, settings, (err, addresses, family) => {
          if (err) {
            return done(err, '', 0);
          }
          pins.push(Array.isArray(addresses) ? addresses : [{ address: addresses, family }]);
          done(null, Array.isArray(addresses) ? [local] : local.address, local.family);
        });
      },
    });
  });
  return {
    host,
    pins,
    read: (path = '/prompt.json#/prompt') => prompts(['http://' + host + path]),
  };
}

it('requests plain and compressed references at the address validated for each read', async () => {
  const { host, read, pins } = await serve((req, res) => {
    const encoded = req.url === '/gzip.json';
    const body = JSON.stringify({ prompt: [req.method, req.headers.host, req.url].join(' ') });
    res.setHeader('content-encoding', encoded ? 'gzip' : 'identity');
    res.end(encoded ? gzipSync(body) : body);
  });
  expect(await read()).toEqual(['GET ' + host + ' /prompt.json']);
  vi.mocked(dns.lookup).mockResolvedValueOnce(dnsAnswer('1.1.1.1') as never);
  expect(await read('/gzip.json#/prompt')).toEqual(['GET ' + host + ' /gzip.json']);
  expect(pins).toEqual([[{ address: publicIp, family: 4 }], [{ address: '1.1.1.1', family: 4 }]]);
  const all = ['schemas.example.com', expect.objectContaining({ all: true })];
  expect(vi.mocked(dns.lookup).mock.calls).toEqual([all, all]);
});

it('refuses to connect the validated socket to a substituted host', async () => {
  const receive = vi.fn((_req, res) => res.end('{"prompt":"wrong host"}'));
  const { read } = await serve(receive, 'attacker.example.com');
  await expect(read()).rejects.toThrow(/No validated address.*attacker.example.com/);
  expect(receive).not.toHaveBeenCalled();
  expect(dns.lookup).toHaveBeenCalledOnce();
});

it('applies the 50 MiB limit to the expanded gzip body', async () => {
  const limit = 50 * 1024 * 1024;
  const body = gzipSync(Buffer.alloc(limit + 1, ' '));
  const { read } = await serve((_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': body.length });
    res.end(body);
  });
  await expect(read()).rejects.toThrow('exceeds the maxContentLength of 52428800 bytes');
});

it('blocks a private redirect before dispatching the second request', async () => {
  const { read } = await serve((req, res) => {
    res.writeHead(302, {
      location: 'http://private.example.com:' + req.socket.localPort + '/secret.json',
    });
    res.end();
  });
  vi.mocked(dns.lookup).mockImplementation(
    async (host) => dnsAnswer(host === 'private.example.com' ? local.address : publicIp) as never,
  );
  await expect(read()).rejects.toThrow(/Unsafe URL blocked.*private.example.com/);
  expect(http.Agent.prototype.createConnection).toHaveBeenCalledOnce();
});

it('resolves merged external pointers against their respective source documents', async () => {
  const docs: Record<string, object> = {
    '/schemas/root.json': {
      prompt: { $ref: 'target/prompt.json', source: { $ref: 'value.json#/value' } },
    },
    '/schemas/target/prompt.json': { target: { $ref: 'value.json#/value' } },
    '/schemas/value.json': { value: 'source scope' },
    '/schemas/target/value.json': { value: 'target scope' },
  };
  const { read } = await serve((req, res) => {
    const doc = docs[req.url!];
    res.writeHead(doc ? 200 : 404);
    res.end(JSON.stringify(doc));
  });
  expect(await read('/schemas/root.json#/prompt')).toEqual([
    { source: 'source scope', target: 'target scope' },
  ]);
});

it.each([
  ['present', 200],
  ['missing', 404],
] as const)(
  'awaits a %s shared nested document and loads each document once',
  async (_, status) => {
    const nestedRequested = createDeferred<void>();
    const releaseNested = createDeferred<void>();
    onTestFinished(() => releaseNested.resolve());
    const reads: Record<string, number> = {};
    const docs: Record<string, object> = {
      '/left.json': { prompt: { $ref: 'shared.json#/prompt' } },
      '/right.json': { prompt: { $ref: 'shared.json#/prompt' } },
      '/shared.json': { prompt: { $ref: 'nested.json#/prompt' } },
    };
    const { host } = await serve((req, res) => {
      const url = req.url!;
      reads[url] = (reads[url] ?? 0) + 1;
      if (url === '/nested.json') {
        nestedRequested.resolve();
        void releaseNested.promise.then(() => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ prompt: 'fully resolved nested prompt' }));
        });
        return;
      }
      const doc = docs[url];
      res.writeHead(doc ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(doc));
    });
    const refs = Array.from(
      { length: 20 },
      (_, index) => `http://${host}/${index % 2 ? 'left' : 'right'}.json#/prompt`,
    );
    const loading = prompts(refs);
    // Catch premature resolution or rejection instead of waiting for a request that never arrives.
    await Promise.race([
      nestedRequested.promise,
      loading.then(
        () => {
          throw new Error('Dereferencing completed before the nested document was requested');
        },
        (error) => {
          throw error;
        },
      ),
    ]);
    releaseNested.resolve();

    if (status === 200) {
      await expect(loading).resolves.toEqual(Array(20).fill('fully resolved nested prompt'));
    } else {
      await expect(loading).rejects.toMatchObject({ code: 'ERESOLVER' });
    }
    expect(reads).toEqual({
      '/left.json': 1,
      '/right.json': 1,
      '/shared.json': 1,
      '/nested.json': 1,
    });
  },
);

it('rejects HTTP upgrades and closes the upgraded socket', async () => {
  let socket: Socket | undefined;
  const { read } = await serve((req, res) => {
    socket = req.socket;
    res.writeHead(101, { connection: 'Upgrade', upgrade: 'websocket' });
    res.flushHeaders();
  });
  await expect(read()).rejects.toThrow('Unexpected HTTP protocol upgrade');
  await expect.poll(() => socket?.destroyed).toBe(true);
});

it.each([
  '169.254.169.254',
  '10.0.0.10',
  '172.16.0.10',
  '192.168.1.10',
  '100.64.0.10',
  '127.0.0.1',
  '::1',
  'fc00::1',
  'fd00::1',
  'fe80::1',
  'fd00:ec2::254',
  '::ffff:169.254.169.254',
  '::ffff:127.0.0.1',
  '::ffff:10.0.0.10',
  '::ffff:172.16.0.10',
  '::ffff:192.168.1.10',
  publicIp + ',::1',
])('blocks a reference resolving to %s before opening a connection', async (addresses) => {
  vi.mocked(dns.lookup).mockResolvedValue(dnsAnswer(addresses) as never);
  await expect(prompts(['https://metadata.example.com/prompt.json#/prompt'])).rejects.toThrow(
    'Unsafe URL blocked',
  );
  expect(http.Agent.prototype.createConnection).not.toHaveBeenCalled();
  expect(https.Agent.prototype.createConnection).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

async function createLocalSchema(schema: object) {
  const directory = await fs.promises.mkdtemp(path.join(tmpdir(), 'promptfoo-reference-origin-'));
  onTestFinished(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'schema.json');
  await fs.promises.writeFile(filePath, JSON.stringify(schema));
  return { directory, filePath, fileUrl: pathToFileURL(filePath).href };
}

function readsOfFile(calls: readonly (readonly unknown[])[], filePath: string) {
  const normalize = (file: string) =>
    process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file);
  return calls.filter(
    ([file]) => typeof file === 'string' && normalize(file) === normalize(filePath),
  );
}

it('keeps inline provider schema references and resolves ordinary config references', async () => {
  const schema = {
    type: 'object',
    properties: {
      item: { $ref: '#/$defs/Item' },
      remote: { $ref: 'https://schema.invalid/item.json' },
    },
    $defs: { Item: { type: 'string' } },
  };
  const config = {
    definitions: { prompt: 'Shared prompt', itemSchema: { type: 'string' } },
    prompts: [{ $ref: '#/definitions/prompt' }],
    providers: [
      {
        id: 'openai:chat:gpt-5-mini',
        config: { response_format: { type: 'json_schema', json_schema: { schema } } },
      },
      { 'openai:codex-sdk': { config: { output_schema: schema } } },
      {
        id: 'openai:agents:fixture',
        config: {
          agent: { outputType: { type: 'json_schema', name: 'fixture', strict: true, schema } },
        },
      },
      { 'openai:codex-sdk': { config: { output_schema: { $ref: '#/definitions/itemSchema' } } } },
    ],
  };
  const resolved = await dereferenceConfig(config as unknown as UnifiedConfig);
  expect(resolved.prompts).toEqual(['Shared prompt']);
  expect(resolved.providers).toEqual([
    config.providers[0],
    config.providers[1],
    config.providers[2],
    { 'openai:codex-sdk': { config: { output_schema: { type: 'string' } } } },
  ]);
  expect(schema.properties.item).toEqual({ $ref: '#/$defs/Item' });
  expect(schema.properties.remote).toEqual({ $ref: 'https://schema.invalid/item.json' });
});

it('resolves annotated config references while keeping local schema roots intact', async () => {
  const local = { $ref: '#/$defs/Item', $defs: { Item: { type: 'string' } } };
  const rawConfig = {
    definitions: { status: { type: 'string', enum: ['ok'] } },
    providers: [
      {
        id: 'openai:chat:model',
        config: {
          response_format: {
            json_schema: { schema: { $ref: '#/definitions/status', description: 'Status' } },
          },
        },
      },
      { id: 'google:fixture', config: { generationConfig: { response_schema: local } } },
      { id: 'opencode:sdk', config: { format: { type: 'json_schema', schema: local } } },
    ],
  };
  const result = await dereferenceConfig(rawConfig as unknown as UnifiedConfig);
  expect(result.providers).toMatchObject([
    {
      config: {
        response_format: {
          json_schema: {
            schema: {
              type: 'string',
              enum: ['ok'],
              description: 'Status',
            },
          },
        },
      },
    },
    { config: { generationConfig: { response_schema: { $ref: '#/$defs/Item' } } } },
    { config: { format: { schema: { $ref: '#/$defs/Item' } } } },
  ]);
});

it.each(['#/%24defs/id', '#%2F%24defs/id'])('keeps %s in a target schema', async ($ref) => {
  const schema = { $ref, $defs: { id: { type: 'string' } } };
  const config = {
    targets: [{ id: 'echo', config: { response_format: { type: 'json_schema', schema } } }],
  };
  const result = await dereferenceConfig(config as unknown as UnifiedConfig);
  expect(result).toMatchObject({
    targets: [{ config: { response_format: { schema: { $ref } } } }],
  });
});

it('resolves annotated encoded and external config refs under response schemas', async () => {
  const status = { type: 'string', enum: ['ready'] };
  const { fileUrl } = await createLocalSchema({ definitions: { status } });
  const refs = ['#/shared%20schemas/status', `${fileUrl}#/definitions/status`];
  const providers = refs.map(($ref) => ({
    id: 'openai:chat:model',
    config: {
      response_format: { json_schema: { schema: { $ref, description: 'Status' } } },
    },
  }));
  const result = await dereferenceConfig({
    'shared schemas': { status },
    providers,
  } as unknown as UnifiedConfig);
  expect(result.providers).toEqual(
    refs.map(() => ({
      id: 'openai:chat:model',
      config: {
        response_format: { json_schema: { schema: { ...status, description: 'Status' } } },
      },
    })),
  );
});

describe('reference document origins', () => {
  it('rejects local file access from a remote document before reading the file', async () => {
    const local = await createLocalSchema({ value: 'local file sentinel' });
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const fixture = await serve((_request, response) => {
      response.end(JSON.stringify({ prompt: { $ref: `${local.fileUrl}#/value` } }));
    });

    await expect(fixture.read()).rejects.toMatchObject({
      code: 'ERESOLVER',
      source: `http://${fixture.host}/prompt.json`,
      path: ['prompt'],
    });
    expect(readsOfFile(readFile.mock.calls, local.filePath)).toHaveLength(0);
    expect(fixture.pins).toHaveLength(1);
  });

  it('checks remote access even when a local document is already cached', async () => {
    const local = await createLocalSchema({ value: 'cached local sentinel' });
    const fixture = await serve((_request, response) => {
      response.end(JSON.stringify({ prompt: { $ref: `${local.fileUrl}#/value` } }));
    });
    await fs.promises.writeFile(
      local.filePath,
      JSON.stringify({
        value: 'cached local sentinel',
        remote: { $ref: `http://${fixture.host}/prompt.json#/prompt` },
      }),
    );
    const readFile = vi.spyOn(fs.promises, 'readFile');

    // The local document must be parsed and cached before its remote child is loaded.
    await expect(
      dereferenceConfig({
        prompts: [{ $ref: `${local.fileUrl}#/remote` }],
        providers: ['echo'],
        tests: [],
      } as unknown as UnifiedConfig),
    ).rejects.toMatchObject({
      code: 'ERESOLVER',
      source: `http://${fixture.host}/prompt.json`,
      path: ['prompt'],
    });
    expect(readsOfFile(readFile.mock.calls, local.filePath)).toHaveLength(1);
    expect(fixture.pins).toHaveLength(1);
  });

  it('does not let a remote document use a file identifier to gain local access', async () => {
    const local = await createLocalSchema({ value: 'local file sentinel' });
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const fixture = await serve((_request, response) => {
      response.end(
        JSON.stringify({
          $id: new URL('canonical.json', local.fileUrl).href,
          prompt: { $ref: 'schema.json#/value' },
        }),
      );
    });

    await expect(fixture.read()).rejects.toMatchObject({
      code: 'ERESOLVER',
      source: `http://${fixture.host}/prompt.json`,
      path: ['prompt'],
    });
    expect(readsOfFile(readFile.mock.calls, local.filePath)).toHaveLength(0);
  });

  it('resolves an embedded file identifier without reading the matching local file', async () => {
    const local = await createLocalSchema({ value: 'physical file sentinel' });
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const fixture = await serve((request, response) => {
      response.end(
        JSON.stringify({
          $id: `http://${request.headers.host}/prompt.json`,
          $defs: { embedded: { $id: local.fileUrl, value: 'embedded value' } },
          prompt: { $ref: `${local.fileUrl}#/value` },
        }),
      );
    });

    expect(await fixture.read()).toEqual(['embedded value']);
    expect(readsOfFile(readFile.mock.calls, local.filePath)).toHaveLength(0);
    expect(fixture.pins).toHaveLength(1);
  });

  it('allows a local document with an HTTP identifier to reference another local file', async () => {
    const local = await createLocalSchema({ value: 'local value' });
    const root = await createLocalSchema({
      $id: 'https://schemas.example.com/canonical.json',
      prompt: { $ref: `${local.fileUrl}#/value` },
    });
    const request = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('unexpected outbound HTTPS request');
    });
    syncBuiltinESMExports();

    const config = await dereferenceConfig({
      prompts: [{ $ref: `${root.fileUrl}#/prompt` }],
      providers: ['echo'],
      tests: [],
    } as unknown as UnifiedConfig);
    expect(config.prompts).toEqual(['local value']);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['yaml', 'json', 'jsonl'])(
    'rejects remote filesystem references in %s test files',
    async (extension) => {
      const local = await createLocalSchema({ value: 'local test sentinel' });
      const fixture = await serve((_request, response) => {
        response.end(JSON.stringify({ prompt: { $ref: `${local.fileUrl}#/value` } }));
      });
      const testCase = { vars: { value: { $ref: `http://${fixture.host}/prompt.json#/prompt` } } };
      const testFile = path.join(local.directory, `tests.${extension}`);
      await fs.promises.writeFile(
        testFile,
        JSON.stringify(extension === 'jsonl' ? testCase : [testCase]),
      );
      const readFile = vi.spyOn(fs.promises, 'readFile');

      await expect(loadTestsFromGlob(testFile)).rejects.toMatchObject({
        code: 'ERESOLVER',
        source: `http://${fixture.host}/prompt.json`,
        path: ['prompt'],
      });
      expect(readsOfFile(readFile.mock.calls, local.filePath)).toHaveLength(0);
      expect(fixture.pins).toHaveLength(1);
    },
  );
});

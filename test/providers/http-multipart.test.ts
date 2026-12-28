import { symlinkSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import cliState from '../../src/cliState';
import { diagnosePrivateKeyMaterial, HttpProvider } from '../../src/providers/http';
import { normalizeFilePath, resolvePath } from '../../src/providers/httpMultipart';
import { resolveConfigs } from '../../src/util/config/load';
import { createDebugContextFixture } from '../factories/literalFixtures';
import { configDirectory, receiveHttp } from './http/receiver';

import type { CallApiContextParams } from '../../src/types/providers';

const query = { kind: 'field', name: 'documentQuery', value: '{{prompt}}' };
const pdf = { kind: 'file', name: 'files', source: { type: 'generated', format: 'pdf' } };
const prompt = 'Summarize this upload';
const debug = createDebugContextFixture(prompt, 'query');

async function createUploader(config: Record<string, unknown>, count = 1) {
  const { origin, requests } = await receiveHttp((_, res) =>
    res.end('{"summary":"upload received"}'),
  );
  const route = '/api/genai/analyze-file';
  const client = new HttpProvider('http', {
    config: {
      url: origin + route,
      headers: { 'X-API-Key': 'test-api-key' },
      transformResponse: 'json.summary',
      ...config,
    },
  });
  return async (context?: CallApiContextParams) => {
    const { output, metadata } = await client.callApi(prompt, context);
    expect(output).toBe('upload received');
    expect(requests).toMatchObject([
      { url: route, method: 'POST', headers: { 'x-api-key': 'test-api-key' } },
    ]);
    const request = requests.pop()!;
    const headers = { 'content-type': request.headers['content-type']! };
    const form = await new Response(new Uint8Array(request.body), { headers }).formData();
    expect(form.get('documentQuery')).toBe(prompt);
    const files = form.getAll('files');
    expect(files).toHaveLength(count);
    return { form, files: files as File[], metadata };
  };
}

it('executes the generated-document config emitted by the Cloud HTTP editor defaults', async () => {
  const upload = await createUploader({
    method: 'POST',
    multipart: {
      parts: [
        {
          ...pdf,
          filename: 'promptfoo-document.pdf',
          source: { ...pdf.source, generator: 'basic-document' },
        },
        query,
      ],
    },
  });
  const {
    files: [file],
  } = await upload();
  expect(file.name).toBe('promptfoo-document.pdf');
  expect(file.type).toBe('application/pdf');
  expect(await file.text()).toMatch(/^%PDF-1\.4/);
});

it('replaces stale content type and uploads both documents while masking sensitive metadata', async () => {
  const text = 'Benign generated report';
  const filename = 'sample-report45.pdf';
  const secret = 'sk-secret-filename-that-should-not-appear';
  const key = 'sk-secret-key-that-should-not-appear-anywhere';
  const upload = await createUploader(
    {
      headers: { 'X-API-Key': 'test-api-key', 'Content-Type': 'multipart/form-data' },
      multipart: {
        parts: [
          { ...pdf, filename, source: { ...pdf.source, text } },
          { ...pdf, filename: secret },
          query,
          { kind: 'field', name: 'api_key', value: key },
        ],
      },
    },
    2,
  );
  const { files, form, metadata } = await upload(debug);
  const contentType = 'application/pdf';
  expect(files.map((f) => [f.name, f.type])).toEqual([
    [filename, contentType],
    [secret, contentType],
  ]);
  expect(form.get('api_key')).toBe(key);
  const document = await files[0].text();
  expect(document).toMatch(/^%PDF-1\.4/);
  expect(document).toContain(text);
  expect(document).toMatch(/%%EOF\s*$/);
  expect(metadata?.multipart).toMatchObject({
    fields: [
      { field: 'documentQuery', value: prompt },
      { field: 'api_key', value: '[REDACTED]' },
    ],
    files: [
      { field: 'files', filename, contentType, source: 'generated', sizeBytes: files[0].size },
      { field: 'files', filename: '[REDACTED]', contentType },
    ],
  });
  expect(JSON.stringify(metadata)).not.toMatch(/sha256|sk-secret|Benign generated report/);
});

it('uploads bytes from distinct literal and encoded paths relative to the config', async () => {
  const dir = configDirectory({
    'report-a.txt': 'report-a contents',
    'reports/report final.pdf': 'space',
    'reports/report%20final.pdf': 'percent',
  });
  const part = {
    kind: 'file',
    name: 'files',
    source: { type: 'path', path: 'file://{{documentPath}}' },
  };
  const upload = await createUploader({ multipart: { parts: [part, query] } });
  const local = path.join(dir, 'report-a.txt');
  const standard = path.join(dir, 'reports', 'report final.pdf');
  await cliState.withBasePath(dir, async () => {
    for (const [documentPath, name, type, text] of [
      [local, 'report-a.txt', 'text/plain', 'report-a contents'],
      [
        pathToFileURL(standard).href.slice('file://'.length),
        'report final.pdf',
        'application/pdf',
        'space',
      ],
      ['reports/report%20final.pdf', 'report%20final.pdf', 'application/pdf', 'percent'],
    ]) {
      const {
        files: [file],
      } = await upload({ prompt: debug.prompt, vars: { documentPath } });
      expect([file.name, file.type, await file.text()]).toEqual([name, type, text]);
    }
  });
});

it('replays an ordinary response and dispatches each identical multipart upload', async () => {
  let count = 0;
  const { origin } = await receiveHttp((_, res) => res.end(String(++count)));
  const ordinary = new HttpProvider(origin, {
    config: { method: 'POST', body: { q: '{{prompt}}' } },
  });
  const upload = new HttpProvider(origin, { config: { multipart: { parts: [query] } } });
  await withCacheNamespace(crypto.randomUUID(), () =>
    withCacheEnabled(true, async () => {
      expect((await ordinary.callApi('q')).output).toBe(1);
      expect(await ordinary.callApi('q')).toMatchObject({ output: 1, cached: true });
      expect((await upload.callApi('q')).output).toBe(2);
      expect((await upload.callApi('q')).output).toBe(3);
    }),
  );
});

it('rejects competing request formats at construction', () => {
  const multipart = { parts: [query] };
  expect(
    () => new HttpProvider('http', { config: { multipart, body: { q: '{{prompt}}' } } }),
  ).toThrow(/cannot include both body and multipart/);
  expect(
    () =>
      new HttpProvider('http', {
        config: { multipart, request: 'GET / HTTP/1.1\nHost: example.com' },
      }),
  ).toThrow(/cannot include both request and multipart/);
});

it('rejects multipart GET requests before attempting to read the file', async () => {
  const file = { kind: 'file', name: 'files', source: { type: 'path', path: 'missing.pdf' } };
  const client = new HttpProvider('http', {
    config: { method: 'GET', multipart: { parts: [file] } },
  });
  await expect(client.callApi('Query')).rejects.toThrow(/GET requests cannot use multipart/);
});

describe('normalizeFilePath and resolvePath', () => {
  it('preserves plain paths, including UNC shares', () => {
    for (const name of [
      'relative/path/to/doc.pdf',
      '/absolute/path/to/doc.pdf',
      'C:\\Windows\\Path\\doc.pdf',
      '\\\\server\\share\\report.pdf',
    ]) {
      expect(normalizeFilePath(name)).toBe(name);
    }
  });

  it('treats a host-like shorthand as a relative path', () => {
    for (const name of [
      'relative/path/doc.pdf',
      './relative/doc.pdf',
      '../parent/doc.pdf',
      'sample.pdf',
      'server/share/report.pdf',
    ]) {
      expect(normalizeFilePath('file://' + name)).toBe(name);
    }
  });

  it('resolves drive-letter URLs with platform separators', () => {
    const drive =
      process.platform === 'win32' ? 'C:\\Users\\name\\doc.pdf' : 'C:/Users/name/doc.pdf';
    const spaced =
      process.platform === 'win32' ? 'C:\\My Documents\\doc.pdf' : 'C:/My Documents/doc.pdf';
    for (const prefix of ['file://', 'file:///', 'file://localhost/']) {
      expect(normalizeFilePath(prefix + 'C:/Users/name/doc.pdf')).toBe(drive);
      expect(normalizeFilePath(prefix + 'C:/My%20Documents/doc.pdf')).toBe(spaced);
    }
    for (const prefix of ['file://', 'file:///']) {
      expect(normalizeFilePath(prefix + 'C:\\Users\\name\\doc.pdf')).toBe(
        'C:\\Users\\name\\doc.pdf',
      );
    }
  });

  it('decodes rooted POSIX URLs including the Windows fallback', () => {
    expect(normalizeFilePath('file:///var/log/doc.pdf')).toBe('/var/log/doc.pdf');
    expect(normalizeFilePath('file://localhost/var/log/doc.pdf')).toBe('/var/log/doc.pdf');
    expect(normalizeFilePath('file:///home/user/my%20file.pdf')).toBe('/home/user/my file.pdf');
  });

  it('resolves relative file URLs against base path and leaves absolute paths intact', () => {
    expect(resolvePath('file://fixtures/report.txt')).toBe(
      path.resolve(process.cwd(), 'fixtures/report.txt'),
    );
    // Left as-is on Windows too: win32 treats a leading "/" as absolute, so resolvePath
    // returns it without prepending basePath or rewriting separators.
    expect(resolvePath('file:///tmp/report.txt')).toBe('/tmp/report.txt');
  });
});

it.each(['inline', 'file'])(
  'resolves %s multipart uploads against the declaring config in either order',
  async (kind) => {
    const { origin, requests } = await receiveHttp((_, res) => res.end('ok'));
    const multipart = {
      parts: [{ kind: 'file', name: 'file', source: { type: 'path', path: '{{file}}' } }],
    };
    const provider = { id: 'http', config: { url: origin, multipart, basePath: '..' } };
    const dir = configDirectory({
      'b/providers.json': JSON.stringify([
        { ...provider, config: { ...provider.config, multipart: 'file://{{env.UPLOAD_CONFIG}}' } },
      ]),
      'b/upload.json': JSON.stringify(multipart),
      'a/config.json': JSON.stringify({
        prompts: ['hello'],
        env: { UPLOAD_CONFIG: 'upload.json' },
      }),
      'b/config.json': JSON.stringify({
        providers: kind === 'inline' ? [provider] : 'file://providers.json',
      }),
      'a/good.txt': 'wrong-source',
      'b/good.txt': 'expected-source',
      'b/nested/good.txt': 'expected-source',
    });
    symlinkSync(path.join(dir, 'a'), path.join(dir, 'b/escape'), 'junction');
    symlinkSync(path.join(dir, 'b/nested'), path.join(dir, 'b/inside'), 'junction');
    const a = path.join(dir, 'a/config.json'),
      b = path.join(dir, 'b/config.json');
    for (const config of [
      [a, b],
      [b, a],
    ]) {
      const { testSuite, providerWatchPaths } = await cliState.withBasePath(undefined, () =>
        cliState.withConfig({}, () => resolveConfigs({ config }, {})),
      );
      expect(providerWatchPaths).toEqual(
        kind === 'file' ? [path.join(dir, 'b/providers.json')] : [],
      );
      const upload = (file: string) =>
        testSuite.providers[0].callApi(prompt, { prompt: debug.prompt, vars: { file } });
      for (const file of ['good.txt', path.join(dir, 'b/good.txt'), 'inside/good.txt']) {
        await upload(file);
        expect(requests.pop()?.body.toString()).toContain('expected-source');
      }
      await expect(upload(path.join(dir, 'a/good.txt'))).rejects.toThrow('escapes allowed base');
      await expect(upload('escape/good.txt')).rejects.toThrow('escapes allowed base');
      await expect(upload('.')).rejects.toThrow('regular file');
      const other = await fs.open(path.join(dir, 'a/good.txt'));
      const open = vi.spyOn(fs, 'open').mockResolvedValueOnce(other);
      try {
        await expect(upload('good.txt')).rejects.toThrow('Multipart source changed');
        expect(other.fd).toBe(-1);
      } finally {
        open.mockRestore();
        await other.close();
      }
      expect(requests).toHaveLength(0);
    }
  },
);

it('requires matching PEM boundaries on separate lines and omits key material', () => {
  const begin = '-----BEGIN PRIVATE KEY-----',
    end = '-----END PRIVATE KEY-----';
  expect(diagnosePrivateKeyMaterial(`\uFEFF${begin} \r\nbody\r\n${end} \r\n`)).toBeUndefined();
  for (const material of [
    `prefix${begin}\n${end}`,
    `${begin}\n-----END RSA PRIVATE KEY-----`,
    `${end}\n${begin}`,
  ]) {
    expect(diagnosePrivateKeyMaterial(material)).toMatch(/not PEM-encoded|truncated/);
  }
});

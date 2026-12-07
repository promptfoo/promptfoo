import fs from 'node:fs/promises';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import type { ClientRequest, IncomingMessage } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { requestImage, downloadImage } = require('../../scripts/imageGeneration.cjs') as {
  requestImage: (data: string, apiKey: string) => Promise<{ url?: string; b64_json?: string }>;
  downloadImage: (url: string, filepath: string) => Promise<void>;
};

function mockHttps(method: 'request' | 'get') {
  const request = new PassThrough();
  const response = Object.assign(new PassThrough(), { statusCode: 200 });
  let onResponse: (response: IncomingMessage) => void;
  const spy = vi.spyOn(https, method).mockImplementation((...args: unknown[]) => {
    onResponse = args.find((arg) => typeof arg === 'function') as typeof onResponse;
    return request as unknown as ClientRequest;
  });

  return {
    request,
    response,
    spy,
    respond() {
      onResponse(response as unknown as IncomingMessage);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('image generation request', () => {
  it('sends the blog CLI Unicode prompt with its UTF-8 byte length', async () => {
    const transport = mockHttps('request');
    const write = vi.spyOn(fs, 'writeFile').mockResolvedValue();
    const scriptPath = require.resolve('../../scripts/generate-blog-image.cjs');
    const scriptRequire = createRequire(scriptPath);
    const prompt = 'A panda 🐼 visiting a café in 東京';
    const result = runInNewContext(await fs.readFile(scriptPath, 'utf8'), {
      require: (id: string) =>
        id === '../src/util/envFile.ts' ? { loadEnvFiles: vi.fn() } : scriptRequire(id),
      __dirname: path.dirname(scriptPath),
      Buffer,
      console: { log: vi.fn(), error: vi.fn() },
      process: {
        argv: ['node', scriptPath, '--prompt', prompt],
        env: { OPENAI_API_KEY: 'test-api-key' },
        exit: (code: number) => {
          throw new Error(`Unexpected process exit: ${code}`);
        },
      },
    }) as Promise<void>;

    expect(transport.request.writableEnded).toBe(true);
    const data = transport.request.read().toString('utf8');
    const options = transport.spy.mock.calls[0][0] as https.RequestOptions;
    transport.respond();
    transport.response.write(Buffer.from('{"data":['));
    transport.response.write('{"b64_json":"aW1hZ2U="},{"b64_json":"b3RoZXI="}]}');
    transport.response.end();
    await result;

    expect(JSON.parse(data)).toMatchObject({ model: 'gpt-image-1', prompt });
    expect(options).toMatchObject({
      hostname: 'api.openai.com',
      path: '/v1/images/generations',
      method: 'POST',
    });
    expect(Number(options.port ?? 443)).toBe(443);
    const headers = new Headers(options.headers as Record<string, string>);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('authorization')).toBe('Bearer test-api-key');
    expect(Number(headers.get('content-length'))).toBe(Buffer.byteLength(data));
    expect(write).toHaveBeenCalledExactlyOnceWith(
      path.join(path.dirname(scriptPath), '..', 'site', 'static', 'img', 'blog', 'blog-image.png'),
      Buffer.from('image'),
    );
  });

  function requestWithResponse(body: string, status = 200) {
    const { respond, response } = mockHttps('request');
    const result = requestImage('{}', 'test-api-key');
    response.statusCode = status;
    respond();
    response.end(body);
    return result;
  }

  it('returns the first generated image', async () => {
    const first = { url: 'https://example.com/first.png' };
    const body = JSON.stringify({ data: [first, { b64_json: 'second' }] });
    await expect(requestWithResponse(body)).resolves.toEqual(first);
  });

  it('rejects an API error response', async () => {
    const body = JSON.stringify({ error: { message: 'Invalid API key' } });
    await expect(requestWithResponse(body, 401)).rejects.toThrow('Invalid API key');
  });

  it('rejects invalid JSON', async () => {
    await expect(requestWithResponse('<html>Unavailable</html>')).rejects.toBeInstanceOf(
      SyntaxError,
    );
  });

  it('rejects request connection errors', async () => {
    const transport = mockHttps('request');
    const error = new Error('Connection reset');
    const result = requestImage('{}', 'test-api-key');
    transport.request.emit('error', error);
    await expect(result).rejects.toBe(error);
  });
});

describe('image download', () => {
  const output = '/output/image.png';

  function startDownload() {
    const transport = mockHttps('get');
    const write = vi.spyOn(fs, 'writeFile').mockResolvedValue();
    const result = downloadImage('https://example.com/image.png', output);
    return { transport, write, result };
  }

  it('waits for the response to complete before writing all bytes', async () => {
    const { transport, write, result } = startDownload();
    transport.respond();
    transport.response.write(Buffer.from([0, 1, 255]));
    transport.response.write('tail');
    expect(write).not.toHaveBeenCalled();
    transport.response.end();
    await result;
    expect(write).toHaveBeenCalledExactlyOnceWith(
      output,
      Buffer.concat([Buffer.from([0, 1, 255]), Buffer.from('tail')]),
    );
  });

  it.each([400, 500])(
    'drains a rejected HTTP %s response without writing a file',
    async (status) => {
      const { transport, write, result } = startDownload();
      vi.spyOn(transport.response, 'resume');
      transport.response.statusCode = status;
      transport.respond();
      await expect(result).rejects.toThrow(`Failed to download image: ${status}`);
      expect(transport.response.resume).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each(['request', 'response'] as const)(
    'rejects %s errors without writing a file',
    async (source) => {
      const { transport, write, result } = startDownload();
      const error = new Error('Stream failed');
      transport.respond();
      transport[source].emit('error', error);
      await expect(result).rejects.toBe(error);
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('preserves write errors when cleanup fails: %s', async (cleanupFails) => {
    const { transport, write, result } = startDownload();
    const error = new Error('Disk full');
    write.mockRejectedValue(error);
    const unlink = vi.spyOn(fs, 'unlink');
    if (cleanupFails) {
      unlink.mockRejectedValue(new Error('Cleanup failed'));
    } else {
      unlink.mockResolvedValue();
    }
    transport.respond();
    transport.response.end(Buffer.from('image'));
    await expect(result).rejects.toBe(error);
    expect(unlink).toHaveBeenCalledExactlyOnceWith(output);
  });
});

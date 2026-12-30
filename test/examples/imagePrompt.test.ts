import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { getSysExecutable } from '../../src/python/pythonUtils';

const cwd = path.resolve(__dirname, '../../examples/compare-claude-vs-gpt-image');
const { formatImagePrompt } = createRequire(import.meta.url)(path.join(cwd, 'prompt.cjs'));
const python = `
import io, json, sys, prompt
def read_image(url, timeout):
    response = io.BytesIO(b"png")
    response.headers = {"Content-Type": "text/html" if url.endswith("login") else "IMAGE/PNG; charset=binary"}
    return response
prompt.urlopen = read_image
def format_image(context):
    try:
        return prompt.format_image_prompt(context)
    except ValueError:
        return None
print(json.dumps(list(map(format_image, json.load(sys.stdin)))))
`;

afterEach(() => vi.unstubAllGlobals());

const url = 'https://example.org/image.png';
const instruction = 'Describe the image in detail.';
const chat = (image: object) => [
  { role: 'system', content: instruction },
  { role: 'user', content: [image] },
];
const claude = chat({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'cG5n' },
});

const cases = [
  ['openai:gpt-6-luna', url, chat({ type: 'image_url', image_url: { url } })],
  ['anthropic:messages:claude', url, claude],
  ['bedrock:us.anthropic.claude', url, claude],
  [
    'google:gemini-4',
    url,
    [{ parts: [{ inline_data: { mime_type: 'image/png', data: 'cG5n' } }, { text: instruction }] }],
  ],
  ['openai:gpt-6-luna', 'file:///private', null],
  ['openai:gpt-6-luna', 'https://user:pass@example.org', null],
  ['anthropic:claude', 'https://example.org/login', null],
  ['unknown', url, null],
] as const;
const context = (id: string, image_url: string) => ({
  provider: { id, label: 'unrelated' },
  vars: { image_url },
});

it.each(cases)('formats %s images by ID in JavaScript', async (id, image_url, expected) => {
  const fetch = vi.fn(
    async () =>
      new Response('png', {
        headers: {
          'Content-Type': image_url.endsWith('login') ? 'text/html' : 'IMAGE/PNG; charset=binary',
        },
      }),
  );
  vi.stubGlobal('fetch', fetch);
  if (expected) {
    expect(await formatImagePrompt(context(id, image_url))).toEqual(expected);
  } else {
    await expect(formatImagePrompt(context(id, image_url))).rejects.toThrow();
  }
  expect(fetch).toHaveBeenCalledTimes(id === 'unknown' || id.startsWith('openai:') ? 0 : 1);
});

it('formats the same images in Python', async () => {
  const executable = (await getSysExecutable()) ?? 'python';
  const output = execFileSync(executable, ['-B', '-c', python], {
    cwd,
    input: JSON.stringify(cases.map(([id, url]) => context(id, url))),
    encoding: 'utf8',
  });
  expect(JSON.parse(output)).toEqual(cases.map(([, , expected]) => expected));
});

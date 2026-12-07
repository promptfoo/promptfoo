const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { downloadImage, MAX_BYTES } = require('./save-images.cjs');
const { check } = require('./image-url.cjs');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==', 'base64');
const good = '![fixture](https://replicate.delivery/example.png?signature=synthetic)';

test('rejects attacker destinations before fetching', async () => {
  let calls = 0;
  for (const bad of [
    '![fixture](https://replicate.delivery.attacker.invalid/image)',
    '![fixture](https://attacker.invalid/?replicate.delivery)',
    '![fixture](https://user@replicate.delivery/image)',
    '![fixture](http://replicate.delivery/image)',
  ]) {
    assert.equal(check(bad), false);
    await assert.rejects(downloadImage(bad, { fetchImpl: async () => { calls++; } }));
  }
  assert.equal(calls, 0);
});

test('rejects redirects, bad media, and oversized responses', async () => {
  let calls = 0;
  const redirect = async (_url, options) => { calls++; assert.equal(options.redirect, 'error'); return new Response(null, { status: 302, headers: { location: 'https://attacker.invalid' } }); };
  await assert.rejects(downloadImage(good, { fetchImpl: redirect }));
  assert.equal(calls, 1);
  await assert.rejects(downloadImage(good, { fetchImpl: async () => new Response('PRIVATE_SENTINEL', { headers: { 'content-type': 'image/png' } }) }));
  await assert.rejects(downloadImage(good, { fetchImpl: async () => new Response(PNG, { headers: { 'content-type': 'image/png', 'content-length': String(MAX_BYTES + 1) } }) }));
});

test('saves an authored PNG under a random filename', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'replicate-example-'));
  try {
    const filename = await downloadImage(good, { outputDir: dir, fetchImpl: async (_url, options) => { assert.equal(options.redirect, 'error'); return new Response(PNG, { headers: { 'content-type': 'image/png' } }); } });
    assert.match(filename, /^[0-9a-f-]{36}\.png$/);
    assert.deepEqual(await fs.readFile(path.join(dir, filename)), PNG);
    assert.equal(check('![fixture](<https://replicate.delivery/image(a).png>)'), true);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

import fs from 'node:fs';
import path from 'node:path';

import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as esm from '../../src/esm';
import logger from '../../src/logger';
import { createApp, findStaticDir } from '../../src/server/server';
import { createTempDir, removeTempDir } from '../util/utils';

it('serves the bundled UI until the development layout has an index', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const base = path.join(dir, 'server');
  const dev = path.join(base, 'app');
  const bundled = path.join(dir, 'app');
  fs.mkdirSync(dev, { recursive: true });
  fs.mkdirSync(bundled);
  const directory = vi.spyOn(esm, 'getDirectory').mockReturnValue(base);
  onTestFinished(() => directory.mockRestore());
  const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warning.mockRestore());
  expect(findStaticDir()).toBe(dev);
  expect(warning).toHaveBeenCalledWith(`Static directory not found at ${dev} or ${bundled}`);
  fs.writeFileSync(path.join(bundled, 'index.html'), 'bundled viewer');
  await request(createApp()).get('/').expect(200, 'bundled viewer');
  await request(createApp())
    .get('/eval/imported.js')
    .expect('Content-Type', /text\/html/)
    .expect(200, 'bundled viewer');
  fs.writeFileSync(path.join(bundled, 'bundle.js'), 'export {}');
  await request(createApp())
    .get('/bundle.js')
    .expect('Content-Type', /application\/javascript/)
    .expect(200, 'export {}');
  fs.writeFileSync(path.join(dev, 'index.html'), 'development viewer');
  await request(createApp()).get('/').expect(200, 'development viewer');
});

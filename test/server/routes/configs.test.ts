import { beforeEach, expect, it } from 'vitest';
import { getDb } from '../../../src/database';
import { configsTable } from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import { createApp } from '../../../src/server/server';
import { setupTestServer } from '../../util/testServer';

const api = setupTestServer(createApp, runDbMigrations);
const root = '/api/configs';
const evalConfig = { name: 'Selected', type: 'eval', config: { prompts: ['Hello {{name}}'] } };

beforeEach(async () => {
  await (await getDb()).delete(configsTable);
});

it('lists saved configs, filters both listing routes by type and loads the selected payload', async () => {
  await api
    .post(root)
    .send({ ...evalConfig, name: 'First', config: { prompts: ['Different'] } })
    .expect(200);
  await api.post(root).send({ name: 'Attack', type: 'redteam', config: {} }).expect(200);
  const { body: saved } = await api.post(root).send(evalConfig).expect(200);
  expect(saved.id).toEqual(expect.any(String));
  expect(saved.createdAt).toBeDefined();
  const all = await api.get(root).expect(200);
  expect(all.body.configs).toHaveLength(3);
  expect(all.body.configs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...saved, type: 'eval', name: 'Selected' }),
      expect.objectContaining({ type: 'redteam', name: 'Attack' }),
    ]),
  );
  for (const suffix of ['?type=redteam', '/redteam']) {
    const filtered = await api.get(root + suffix).expect(200);
    expect(filtered.body.configs).toMatchObject([{ name: 'Attack' }]);
  }
  const detail = await api.get(root + '/eval/' + saved.id).expect(200);
  expect(detail.body).toMatchObject({ ...saved, ...evalConfig });
  await api.get(root + '/redteam/' + saved.id).expect(404, { error: 'Config not found' });
  await api.get(root + '/unknown').expect(200, { configs: [] });
});

it('rejects invalid saves before inserting records', async () => {
  for (const patch of [
    { name: undefined },
    { name: '' },
    { type: undefined },
    { config: undefined },
    { config: null },
  ]) {
    const response = await api
      .post(root)
      .send({ ...evalConfig, ...patch })
      .expect(400);
    expect(response.body.error).toContain(Object.keys(patch)[0]);
  }
  await api.get(root).expect(200, { configs: [] });
  await api.get(root + '?type=').expect(400);
});

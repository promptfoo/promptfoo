import { beforeEach, expect, it } from 'vitest';
import { getDb } from '../../../src/database';
import { configsTable } from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import { createApp } from '../../../src/server/server';
import { ConfigSchemas } from '../../../src/types/api/configs';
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
  const saved = ConfigSchemas.Create.Response.parse(
    (await api.post(root).send(evalConfig).expect(200)).body,
  );
  const { configs } = ConfigSchemas.List.Response.parse((await api.get(root).expect(200)).body);
  expect(configs).toHaveLength(3);
  expect(configs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...saved, type: 'eval', name: 'Selected' }),
      expect.objectContaining({ type: 'redteam', name: 'Attack' }),
    ]),
  );
  for (const [suffix, schema] of [
    ['?type=redteam', ConfigSchemas.List.Response],
    ['/redteam', ConfigSchemas.ListByType.Response],
  ] as const) {
    const { body } = await api.get(root + suffix).expect(200);
    expect(schema.parse(body).configs).toMatchObject([{ name: 'Attack' }]);
  }
  const detail = await api.get(root + '/eval/' + saved.id).expect(200);
  expect(ConfigSchemas.Get.Response.parse(detail.body)).toMatchObject({ ...saved, ...evalConfig });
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

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as observer from '../src/database';
import { createTempDir, removeTempDir } from './util/utils';

let dir: string;
let database: typeof import('../src/database');
let migration: typeof import('../src/migrate');
const exitCode = process.exitCode;
beforeEach(async () => {
  dir = createTempDir();
  vi.resetModules();
  const config = await import('../src/util/config/manage');
  config.setConfigDirectoryPath(dir);
  database = await import('../src/database');
  migration = await import('../src/migrate');
});
afterEach(async () => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  await database.closeDbIfOpen();
  await observer.closeDbIfOpen();
  vi.unstubAllEnvs();
  removeTempDir(dir);
});

async function install(code: string, folder: string, sql: string) {
  const esm = await import('../src/esm');
  vi.spyOn(esm, 'getDirectory').mockReturnValue(dir + '/' + code);
  const base = path.join(dir, folder);
  mkdirSync(path.join(base, 'meta'), { recursive: true });
  writeFileSync(
    path.join(base, 'meta/_journal.json'),
    JSON.stringify({
      entries: [{ idx: 0, version: '6', when: 1, tag: '0000_probe', breakpoints: true }],
    }),
  );
  writeFileSync(path.join(base, '0000_probe.sql'), sql);
}

it.each([
  ['src', 'drizzle'],
  ['dist/src/cli', 'dist/drizzle'],
  ['dist/server/src', 'dist/promptfoo/drizzle'],
])('applies migrations from the %s layout and skips them when reopened', async (code, folder) => {
  await install(code, folder, 'CREATE TABLE books (title TEXT)');
  // Keep the shared in-memory database alive while the CLI closes its connection.
  const reader = await observer.getDb();
  process.exitCode = 1;
  await migration.runDbMigrationsFromCli();
  expect(process.exitCode).toBe(0);
  expect(database.isDbOpen()).toBe(false);
  expect(await reader.all('SELECT title FROM books')).toEqual([]);
  await migration.runDbMigrations();
  const db = await database.getDb();
  expect(await db.all('SELECT title FROM books')).toEqual([]);
});

it('propagates SQL failures to library callers and closes the database on CLI failure', async () => {
  await install('src', 'drizzle', 'INSERT INTO missing VALUES (42)');
  await expect(migration.runDbMigrations()).rejects.toThrow(/missing/);
  process.exitCode = 0;
  await migration.runDbMigrationsFromCli();
  expect(process.exitCode).toBe(1);
  expect(database.isDbOpen()).toBe(false);
});

it('identifies a missing binding in library logs and prints one repair banner on the CLI', async () => {
  const error = Object.assign(new Error("Cannot find module '@libsql/linux-x64-musl'"), {
    code: 'MODULE_NOT_FOUND',
  });
  vi.spyOn(database, 'getDb').mockRejectedValue(error);
  const { default: logger } = await import('../src/logger');
  const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const platform = process.platform + '-' + process.arch;
  const context = { platform, missingPackage: '@libsql/linux-x64-musl' };
  await expect(migration.runDbMigrations()).rejects.toBe(error);
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/binding/), context);
  log.mockClear();
  await migration.runDbMigrationsFromCli();
  expect(process.exitCode).toBe(1);
  expect(log).not.toHaveBeenCalled();
  expect(debug).toHaveBeenCalledWith(expect.stringMatching(/binding/), context);
  expect(stderr).toHaveBeenCalledTimes(1);
  const message = stderr.mock.calls[0][0];
  expect(message).toContain('Required package: @libsql/linux-x64-musl');
  expect(message).toContain(platform);
  expect(message).toContain('libsql-binding-not-found');
});

it('returns no traces for an absent evaluation without opening or creating the database', async () => {
  vi.stubEnv('IS_TESTING', 'false');
  const { TraceStore } = await import('../src/tracing/store');
  await expect(new TraceStore().getTracesByEvaluation('missing-eval')).resolves.toEqual([]);
  expect(database.isDbOpen()).toBe(false);
  expect(existsSync(path.join(dir, 'promptfoo.db'))).toBe(false);
});

it('rereads the journal when another writer has just applied the pending migration', async () => {
  await install('src', 'drizzle', 'CREATE TABLE books (title TEXT)');
  const db = await database.getDb();
  const client = db.$client;
  const apply = client.migrate.bind(client);
  vi.spyOn(client, 'migrate').mockImplementationOnce(async (batch) => {
    await apply(batch);
    return apply(batch);
  });
  await migration.runDbMigrations();
  expect(await db.all('SELECT title FROM books')).toEqual([]);
  expect(await db.all('SELECT hash FROM __drizzle_migrations')).toHaveLength(1);
});

it('reports an existing table when retrying cannot advance the migration journal', async () => {
  await install('src', 'drizzle', 'CREATE TABLE books (title TEXT)');
  const db = await database.getDb();
  await db.run('CREATE TABLE books (author TEXT)');
  const apply = vi.spyOn(db.$client, 'migrate');
  await expect(migration.runDbMigrations()).rejects.toThrow(/books already exists/);
  expect(apply).toHaveBeenCalledTimes(2);
  expect(await db.all('SELECT hash FROM __drizzle_migrations')).toHaveLength(0);
});

import { defineConfig } from 'drizzle-kit';
import { getDbPath, getHostedDatabaseCredentials } from './src/database';

export default defineConfig({
  dialect: 'turso',
  schema: './src/database/tables.ts',
  out: './drizzle',
  dbCredentials: getHostedDatabaseCredentials() ?? {
    url: `file:${getDbPath()}`,
  },
});

import { expect, it } from 'vitest';
import { shouldCopyDrizzlePath } from '../../scripts/postbuild';

it('packages the migration and its journal without the accompanying documentation', () => {
  const migrations = ['0001_migration.sql', 'meta/_journal.json'];
  const files = [...migrations, 'AGENTS.md', 'CLAUDE.md', 'README.md'];
  expect(files.filter(shouldCopyDrizzlePath)).toEqual(migrations);
});

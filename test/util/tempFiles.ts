import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from './utils';

export function setupTempFiles(prefix?: string) {
  let directory: string;
  beforeEach(() => {
    directory = createTempDir(prefix);
  });
  afterEach(() => removeTempDir(directory));
  return {
    get directory() {
      return directory;
    },
    write(name: string, source: string) {
      const file = path.join(directory, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, source);
      return file;
    },
  };
}

// A 0077 umask would make a default file mode look private.
export function usePermissiveUmask() {
  const original = process.umask(0o022);
  onTestFinished(() => {
    process.umask(original);
  });
}

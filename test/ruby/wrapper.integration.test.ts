import fs from 'fs/promises';
import path from 'path';

import { afterEach, expect, it, vi } from 'vitest';
import logger from '../../src/logger';
import { runRubyCode } from '../../src/ruby/wrapper';
import { usePermissiveUmask } from '../util/tempFiles';

afterEach(() => vi.restoreAllMocks());

type WrapperResult = { output: string; files: [string, number, number][] };

it('keeps the script and request files private during execution and removes them afterwards', async () => {
  usePermissiveUmask();
  const debug = vi.spyOn(logger, 'debug');
  const script = `
class Chat
  def self.reply(input)
    files = [__FILE__, *ARGV.last(2)].map do |file|
      [file, File.stat(file).mode & 0777, File.stat(File.dirname(file)).mode & 0777]
    end
    { output: input.sub('input', 'result'), files: files }
  end
end
`;
  const result = await runRubyCode<WrapperResult>(script, 'Chat.reply', ['secret-input']);

  expect(result.output).toBe('secret-result');
  expect(result.files).toHaveLength(3);
  for (const [file, mode, parentMode] of result.files) {
    if (process.platform !== 'win32') {
      expect(mode).toBe(0o600);
      expect(parentMode).toBe(0o700);
    }
    await expect(fs.stat(path.dirname(file))).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(JSON.stringify(debug.mock.calls)).not.toMatch(/secret-input|secret-result/);
});

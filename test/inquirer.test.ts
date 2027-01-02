import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import editor from '@inquirer/editor';
import search from '@inquirer/search';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTerminal } from './util/terminal';
import { createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

describe('interactive prompt dependencies', () => {
  let tty: ReturnType<typeof mockTerminal>;
  let controller: AbortController;
  let output: string;
  let settlement: Promise<void> | undefined;
  let restoreEnv: (() => void) | undefined;
  let tempDir: string | undefined;
  let captureOutput: (data: Buffer) => void;

  beforeEach(() => {
    tty = mockTerminal();
    Object.assign(tty.stdout, { columns: 100, rows: 30 });
    controller = new AbortController();
    output = '';
    settlement = undefined;
    restoreEnv = undefined;
    tempDir = undefined;
    captureOutput = (data: Buffer) => {
      output += stripVTControlCharacters(data.toString());
    };
    tty.stdout.on('data', captureOutput);
  });

  afterEach(async () => {
    controller.abort();
    await settlement;
    restoreEnv?.();
    vi.restoreAllMocks();
    tty.stdout.off('data', captureOutput);
    tty.stdin.destroy();
    tty.stdout.destroy();
    tty.stderr.destroy();
    removeTempDir(tempDir);
  });

  function track(prompt: Promise<string>) {
    // Handle cancellation during cleanup without hiding the result asserted by each test.
    settlement = prompt.then(
      () => {},
      () => {},
    );
    return prompt;
  }

  it('refreshes disabled choices when a search source reuses its objects', async () => {
    const choices: { name: string; value: string; disabled: boolean | string }[] = [
      { name: 'Alberta', value: 'AB', disabled: false },
      { name: 'Manitoba', value: 'MB', disabled: false },
    ];
    const source = vi.fn((term: string | undefined) => {
      choices[0].disabled = term === 'x' ? 'Closed' : false;
      return choices;
    });
    const result = track(
      search(
        { message: 'Select a province', source, theme: { icon: { cursor: '>' } } },
        { input: tty.stdin, output: tty.stdout, signal: controller.signal },
      ),
    );

    await vi.waitFor(() => expect(output).toContain('> Alberta'));
    output = '';
    tty.stdin.write('x');
    await vi.waitFor(() => {
      expect(output).toContain('Closed');
      expect(output).toContain('> Manitoba');
    });
    expect(source).toHaveBeenCalledWith('x', expect.anything());
    tty.stdin.write('\r');
    await expect(result).resolves.toBe('MB');
  });

  function startEditor(options: { firstEdit?: number[]; waitForUserInput?: boolean } = {}) {
    tempDir = createTempDir('promptfoo-editor-');
    const editsDir = path.join(tempDir, 'edits');
    const fixture = path.join(tempDir, 'editor.cjs');
    const counter = path.join(tempDir, 'counter');
    const answer = 'café 🌍\n第二行';
    fs.mkdirSync(editsDir);
    fs.writeFileSync(
      fixture,
      `const fs = require('node:fs');
const [counter, target] = process.argv.slice(2);
const attempt = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
fs.writeFileSync(counter, String(attempt));
const firstEdit = ${JSON.stringify(options.firstEdit ?? answer)};
fs.writeFileSync(target, attempt === 1 ? Buffer.from(firstEdit) : ${JSON.stringify(answer)}, 'utf8');
`,
    );
    restoreEnv = mockProcessEnv({
      VISUAL: undefined,
      EDITOR: `"${process.execPath}" "${fixture}" "${counter}"`,
    });
    const result = track(
      editor(
        {
          message: 'Enter multiline output',
          waitForUserInput: options.waitForUserInput,
          file: { dir: editsDir },
        },
        { input: tty.stdin, output: tty.stdout, signal: controller.signal },
      ),
    );

    return { answer, counter, editsDir, result };
  }

  it('returns the multiline edit when piped input ends after Enter', async () => {
    tty.stdin.isTTY = false;
    const { answer, counter, editsDir, result } = startEditor();

    tty.stdin.end('\n');
    await expect(result).resolves.toBe(answer);
    expect(fs.readFileSync(counter, 'utf8')).toBe('1');
    expect(fs.readdirSync(editsDir)).toEqual([]);
  });

  it.each([
    ['Latin-1', [0x63, 0x61, 0x66, 0xe9]],
    ['NUL-containing text', [0x61, 0x00, 0x62]],
    ['UTF-32', [0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00]],
  ])('recovers from %s editor content with a Unicode retry', async (_encoding, bytes) => {
    const { answer, counter, editsDir, result } = startEditor({
      firstEdit: bytes,
      waitForUserInput: false,
    });

    await vi.waitFor(() => expect(output).toContain('UTF-8'));
    expect(fs.readFileSync(counter, 'utf8')).toBe('1');
    expect(fs.readdirSync(editsDir)).toEqual([]);
    tty.stdin.write('\r');
    await expect(result).resolves.toBe(answer);
    expect(fs.readFileSync(counter, 'utf8')).toBe('2');
    expect(fs.readdirSync(editsDir)).toEqual([]);
  });
});

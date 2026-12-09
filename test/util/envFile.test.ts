import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadEnvFiles } from '../../src/util/envFile';
import { createTempDir, removeTempDir } from './utils';

vi.mock('../../src/util/envFile', async (importOriginal) => importOriginal());
let dir: string;
beforeEach(() => {
  dir = createTempDir();
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.stubEnv('DOTENV_PATH', undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDir(dir);
});
function writeEnv(name: string, content: string, encoding: BufferEncoding = 'utf8') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, encoding);
  return file;
}

it.each([
  {
    name: 'assignments, exports, comments, and whitespace',
    content: [
      '# ignored=value',
      '  export EXPORTED = value # trailing comment',
      'PLAIN =  two words  ',
      'EMPTY=',
      'COMMENT_ONLY= # comment',
      "SINGLE='  quoted # value  '",
      'DOUBLE="  quoted # value  "',
      'BACKTICK=`  quoted # value  `',
    ].join('\n'),
    expected: {
      EXPORTED: 'value',
      PLAIN: 'two words',
      EMPTY: '',
      COMMENT_ONLY: '',
      SINGLE: '  quoted # value  ',
      DOUBLE: '  quoted # value  ',
      BACKTICK: '  quoted # value  ',
    },
  },
  {
    name: 'escaped newlines and carriage returns only in double quotes',
    content:
      'DOUBLE="one\\ntwo\\rthree\\tfour"\nSINGLE=\'one\\ntwo\\rthree\'\nBACKTICK=`one\\ntwo\\rthree`\nPLAIN=one\\ntwo\\rthree',
    expected: {
      DOUBLE: 'one\ntwo\rthree\\tfour',
      SINGLE: 'one\\ntwo\\rthree',
      BACKTICK: 'one\\ntwo\\rthree',
      PLAIN: 'one\\ntwo\\rthree',
    },
  },
  {
    name: 'escaped quotes without truncating values or dropping backslashes',
    content: 'DOUBLE="one\\"two"\nSINGLE=\'one\\\'two\'\nBACKTICK=`one\\`two`',
    expected: {
      DOUBLE: 'one\\"two',
      SINGLE: "one\\'two",
      BACKTICK: 'one\\`two',
    },
  },
  {
    name: 'multiline values in every quote style',
    content: 'DOUBLE="one\n# two"\nSINGLE=\'three\nfour\'\nBACKTICK=`five\nsix`',
    expected: { DOUBLE: 'one\n# two', SINGLE: 'three\nfour', BACKTICK: 'five\nsix' },
  },
  {
    name: 'BOMs and both Windows and carriage-return-only line endings',
    content: '\uFEFFFIRST=one\r\nSECOND=two\rTHIRD="three\rfour"\rLAST=five',
    expected: { FIRST: 'one', SECOND: 'two', THIRD: 'three\nfour', LAST: 'five' },
  },
  {
    name: 'colon assignments and keys containing dots or hyphens',
    content: 'COLON: value\nwith.dot=yes\nwith-hyphen=yes\nNO_SPACE:value\nINVALID KEY=no',
    expected: { COLON: 'value', 'with.dot': 'yes', 'with-hyphen': 'yes' },
  },
  {
    name: 'duplicate keys, literal variable references, and invalid lines',
    content:
      'DUPLICATE=first\nnot an assignment\nDUPLICATE=last\nREFERENCE=${DUPLICATE}\nURL=https://example.com/?a=b\nUNFINISHED="literal\nNEXT=present',
    expected: {
      DUPLICATE: 'last',
      REFERENCE: '${DUPLICATE}',
      URL: 'https://example.com/?a=b',
      UNFINISHED: '"literal',
      NEXT: 'present',
    },
  },
])('parses $name', ({ content, expected }) => {
  const env: NodeJS.ProcessEnv = {};

  loadEnvFiles([writeEnv('values.env', content)], { processEnv: env });

  expect(env).toEqual(expected);
});

it('retains own values, ignores __proto__ and loads keys named after inherited properties', () => {
  const env: NodeJS.ProcessEnv = { EMPTY: '', UNDEFINED: undefined };
  const file = writeEnv(
    'keys',
    'EMPTY=x\nUNDEFINED=x\n__proto__=x\nconstructor=a\ntoString=b\nhasOwnProperty=c',
  );
  loadEnvFiles([file], { processEnv: env });
  expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
  expect(Object.entries(env).sort()).toEqual([
    ['EMPTY', ''],
    ['UNDEFINED', undefined],
    ['constructor', 'a'],
    ['hasOwnProperty', 'c'],
    ['toString', 'b'],
  ]);
});

it('rereads legacy defaults and prefers the modern file, encoding and override settings', () => {
  const legacy = writeEnv('legacy', 'VALUE=café\nFROM=legacy', 'latin1');
  const modern = writeEnv('modern', 'VALUE=café\nFROM=modern', 'utf16le');
  writeEnv('.env', 'VALUE=modern\nFROM=défault');
  const read = () => {
    const env: NodeJS.ProcessEnv = {
      VALUE: 'saved',
      DOTENV_PATH: 'missing',
      DOTENV_ENCODING: 'ascii',
      DOTENV_OVERRIDE: '0',
    };
    loadEnvFiles(undefined, { processEnv: env });
    return [env.VALUE, env.FROM];
  };
  vi.stubEnv('DOTENV_CONFIG_PATH', legacy);
  vi.stubEnv('DOTENV_CONFIG_ENCODING', 'latin1');
  vi.stubEnv('DOTENV_CONFIG_OVERRIDE', 'true');
  expect(read()).toEqual(['café', 'legacy']);

  vi.stubEnv('DOTENV_PATH', modern);
  vi.stubEnv('DOTENV_ENCODING', 'utf16le');
  vi.stubEnv('DOTENV_OVERRIDE', 'false');
  expect(read()).toEqual(['saved', 'modern']);

  vi.stubEnv('DOTENV_PATH', '');
  vi.stubEnv('DOTENV_ENCODING', '');
  vi.stubEnv('DOTENV_OVERRIDE', '');
  expect(read()).toEqual(['saved', 'défault']);

  vi.stubEnv('DOTENV_PATH', path.join(dir, 'missing'));
  expect(read()).toEqual(['saved', undefined]);
  vi.stubEnv('DOTENV_PATH', legacy);
  vi.stubEnv('DOTENV_ENCODING', 'bogus');
  expect(read()).toEqual(['saved', undefined]);
});

it.each(['false', '0', 'NO', 'off', ''])(
  'treats %j as a disabled override for host values and multi-file precedence',
  (setting) => {
    vi.stubEnv('DOTENV_OVERRIDE', setting);
    const first = writeEnv('first', 'LOCAL=file\nNEW=first');
    const last = writeEnv('last', 'NEW=last');
    const env = { LOCAL: 'host' };
    loadEnvFiles([first, last], { processEnv: env });
    expect(env).toEqual({ LOCAL: 'host', NEW: 'first' });
  },
);

it('lets explicit options override the defaults and continues past missing and unreadable files', () => {
  vi.stubEnv('DOTENV_PATH', writeEnv('default', 'WRONG=x'));
  vi.stubEnv('DOTENV_ENCODING', 'latin1');
  vi.stubEnv('DOTENV_OVERRIDE', 'enabled');
  const files = [
    writeEnv('first', 'FROM_FIRST=café\nVALUE=x', 'latin1'),
    path.join(dir, 'missing'),
    dir,
    writeEnv('last', 'LAST=y\nVALUE='),
  ];
  function read(options?: { override?: boolean }) {
    const env: NodeJS.ProcessEnv = { VALUE: 'saved' };
    loadEnvFiles(files, { processEnv: env, ...options });
    return env;
  }
  const merged = { FROM_FIRST: 'café', LAST: 'y' };
  expect(read()).toEqual({ ...merged, VALUE: '' });
  expect(read({ override: undefined })).toEqual({ ...merged, VALUE: 'saved' });
  expect(read({ override: false })).toEqual({ ...merged, VALUE: 'saved' });
  vi.stubEnv('DOTENV_OVERRIDE', 'off');
  expect(read({ override: true })).toEqual({ ...merged, VALUE: '' });
});

it('expands tilde paths and treats an empty list as an explicit selection', () => {
  writeEnv('.env', 'WRONG=x');
  writeEnv('local', 'FOUND=yes');
  vi.spyOn(os, 'homedir').mockReturnValue(dir);
  const processEnv = {};
  loadEnvFiles([], { processEnv });
  loadEnvFiles(['~/local'], { processEnv });
  expect(processEnv).toEqual({ FOUND: 'yes' });
});

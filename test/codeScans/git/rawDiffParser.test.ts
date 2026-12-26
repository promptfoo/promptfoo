import { expect, it } from 'vitest';
import { parseRawDiff } from '../../../src/codeScan/git/rawDiffParser';

it('reads both paths in rename and copy records and resumes at the next metadata field', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const zero = '0'.repeat(40);
  const fields = [
    `:100644 100644 ${shaA} ${shaB} R090`,
    'old.ts',
    'new\tname.ts',
    `:100644 100644 ${shaA} ${shaA} C100`,
    'source.ts',
    'copy.ts',
    `:100644 100644 ${shaA} ${shaB} M`,
    'updated.ts',
    `:000000 100644 ${zero} ${shaB} A`,
    'added.ts',
    `:100644 000000 ${shaA} ${zero} D`,
    'deleted.ts',
    '',
  ];
  expect(parseRawDiff(fields.join('\0'))).toEqual([
    { status: 'R090', path: 'new\tname.ts', shaA, shaB },
    { status: 'C100', path: 'copy.ts', shaA, shaB: shaA },
    { status: 'M', path: 'updated.ts', shaA, shaB },
    { status: 'A', path: 'added.ts', shaA: null, shaB },
    { status: 'D', path: 'deleted.ts', shaA, shaB: null },
  ]);
});

it('retains a valid record between malformed metadata and an incomplete rename', () => {
  const fields = [
    ':bad',
    'bad.ts',
    ':100644 100644 abc def M',
    'ok.ts',
    ':100644 100644 abc def R090',
    'old.ts',
  ];
  const actual = parseRawDiff(fields.join('\0'));
  expect(actual).toEqual([{ status: 'M', path: 'ok.ts', shaA: 'abc', shaB: 'def' }]);
});

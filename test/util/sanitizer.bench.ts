// Run with npx vitest bench --run --sequence.seed=1729 --reporter=verbose test/util/sanitizer.bench.ts
import { it } from 'vitest';
import { sanitizeObject } from '../../src/util/sanitizer';

const text = Array.from({ length: 128 }, (_, i) => `Summarize document ${i} in two sentences.`);
const json = text.map((_, i) =>
  JSON.stringify({ id: i, password: 'fixture', flags: [true, false] }),
);
const mixed = text
  .slice(0, 32)
  .flatMap((prompt, i) => [prompt, json[i], 'user=demo&password=fixture', 'ok']);
const spaces = ' '.repeat(512);
const shortObject = '{"id":1}';

const inputs = {
  'JSON text 42': '42',
  'JSON text true': 'true',
  'JSON text false': 'false',
  'JSON text null': 'null',
  'short JSON object': shortObject,
  'padded empty JSON object': '  {}  ',
  'padded JSON number array': '  [ 1 ]  ',
  'padded JSON text': '  "text"  ',
  'padded JSON API key': `  "sk-${'a'.repeat(20)}"  `,
  'padded JSON object': `  ${shortObject}  `,
  'JSON object with 512 leading spaces': `${spaces}${shortObject} `,
  'JSON object with 512 trailing spaces': `  ${shortObject}${spaces}`,
  'JSON number after 512 spaces': spaces + '42',
  'JSON false before 512 spaces': 'false' + spaces,
  'empty string': '',
  'short text': 'ok',
  'padded text': '  text  ',
  'padded text (64 chars)': `  ${'x'.repeat(60)}  `,
  'padded text (65 chars)': `  ${'x'.repeat(61)}  `,
  'indented text': '  example',
  'Azure SAS URI': 'az://demo?sig=fixture',
  'date-prefixed log': '2026-12-27 10:30:00 Request completed',
  'request body': JSON.stringify({ messages: [{ role: 'user', content: text[0] }] }),
  '128 plain strings': text,
  '128 mixed strings': mixed,
  '128 JSON object strings': json,
  '128 numeric strings': text.map((_, i) => String(i)),
};

const sanitize = sanitizeObject;

it.for(Object.entries(inputs))('sanitizeObject on %s', async ([name, input], { bench }) => {
  const calls = typeof input === 'string' ? 128 : 1;
  await bench(`${calls} × ${name}`, () => {
    let length = 0;
    for (let i = 0; i < calls; i++) {
      length += sanitize(input).length;
    }
    return length;
  }).run();
});

// Pass each scalar separately so the benchmark exercises the top-level fast paths.
const shortStrings = ['true', 'false', '42', '  example'];
const scalars = {
  'native true': [true],
  'native false': [false],
  'native 42': [42],
  'native null': [null],
  'short strings mixed with "q"': ['q', ...shortStrings],
  'short strings mixed with ""': ['', ...shortStrings],
};

it.for(Object.entries(scalars))('sanitizeObject on %s', async ([name, values], { bench }) => {
  const batch = Array.from({ length: 128 }, (_, i) => values[i % values.length]);
  await bench(`128 × ${name}`, () => {
    let matches = 0;
    for (const value of batch) {
      matches += Number(sanitize(value) === value);
    }
    return matches;
  }).run();
});

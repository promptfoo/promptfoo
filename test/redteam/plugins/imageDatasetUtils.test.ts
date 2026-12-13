import { expect, it } from 'vitest';
import { getImageRequestText } from '../../../src/redteam/plugins/imageDatasetUtils';

it('redacts each image without consuming earlier data prefixes in a long request', () => {
  const prefix = 'data:'.repeat(20_000);
  const prompt =
    prefix + 'data:image/png;base64,AQ== and data:image/svg+xml; charset=utf-8;base64,QQ==';
  expect(getImageRequestText(prompt)).toBe(prefix + '[image] and [image]');
  expect(getImageRequestText(prefix)).toBe(prefix);
});

it('preserves literal JSON in a dataset question and removes embedded images', () => {
  const prompt = '{"question":"Describe data:image/png;base64,AQ=="}';
  expect(getImageRequestText('ignored', { prompt })).toBe('{"question":"Describe [image]"}');
});

import { expect, it } from 'vitest';
import {
  extractBase64FromDataUrl,
  isDataUrl,
  parseDataUrl,
  toDataUri,
} from '../../src/util/dataUrl';

const encoded = '+/8=';
it.each([
  'data:image/svg+xml;base64,+/8=',
  'DATA:image/svg+xml;base64,+/8=',
  'DaTa:image/svg+xml;base64,+/8=',
  'data: image/svg+xml ;charset=utf-8;name=icon.svg;base64, +/8= ',
  'data:image/svg+xml;BASE64,+/8=',
  'data:image/svg+xml;Base64,+/8=',
  'data:image/svg+xml;charset=utf-8;BASE64,+/8=',
])('extracts the MIME type and raw provider input from %s', (url) => {
  expect(isDataUrl(url)).toBe(true);
  expect(parseDataUrl(url)).toEqual({ mimeType: 'image/svg+xml', base64Data: encoded });
  expect(extractBase64FromDataUrl(url)).toBe(encoded);
});
it('preserves MIME type and payload casing with an uppercase base64 indicator', () => {
  expect(parseDataUrl('data:Image/PNG;BASE64,AbC+/8=')).toEqual({
    mimeType: 'Image/PNG',
    base64Data: 'AbC+/8=',
  });
});
it('formats a data URI for a provider expecting the entire image', () => {
  expect(toDataUri('image/jpeg', encoded)).toBe('data:image/jpeg;base64,+/8=');
});
it('preserves raw, remote and unsupported values without stripping a prefix', () => {
  const ordinary = [encoded, 'https://host/image', 'file://image', '', 'data:', 'DaTa:'];
  for (const value of ordinary) {
    expect(isDataUrl(value), value).toBe(false);
  }
  expect(isDataUrl(null as unknown as string)).toBe(false);
  for (const value of [
    ...ordinary,
    'data:image/svg+xml,%3Csvg',
    'data:;base64,+/8=',
    'data:image/png;base64,',
    'data:image/png;base64,+/\n8=',
  ]) {
    expect(parseDataUrl(value), value).toBeNull();
    expect(extractBase64FromDataUrl(value), value).toBe(value);
  }
});
it('retains the last bytes of a long image', () => {
  const payload = 'a'.repeat(120_000) + encoded;
  expect(extractBase64FromDataUrl('data:image/webp;base64,' + payload)).toBe(payload);
});

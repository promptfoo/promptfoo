import { describe, expect, it, vi } from 'vitest';
import * as extensions from '../../src/util/fileExtensions';
import { filterByRange, parseFilterRange } from '../../src/util/filterRange';
import { throwsValue } from '../util/throwing';

describe('portable validation through the legacy paths', () => {
  it('recognizes scripts by their full extension', () => {
    expect(extensions.JAVASCRIPT_EXTENSIONS).toEqual(['js', 'cjs', 'mjs', 'ts', 'cts', 'mts']);
    expect(extensions.isJavascriptFile('provider.MTS')).toBe(true);
    expect(extensions.isJavascriptFile('provider.tsx')).toBe(false);
    expect(extensions.isJavascriptFile('ts')).toBe(false);
  });

  it('recognizes case-insensitive media suffixes and bare image types', () => {
    expect(extensions.isImageFile('jpg')).toBe(true);
    expect(extensions.isImageFile('photo.jpg?query=1')).toBe(false);
    expect(extensions.isAudioFile('VOICE.OPUS')).toBe(true);
    expect(extensions.isVideoFile('clip.MP4')).toBe(true);
  });

  it('rejects missing media extensions', () => {
    expect(extensions.isImageFile('file.')).toBe(false);
    expect(extensions.isVideoFile('file.')).toBe(false);
    expect(extensions.isAudioFile('file.')).toBe(false);
  });

  it('keeps all items without a filter', () =>
    expect(filterByRange(['a', 'b'], undefined)).toEqual(['a', 'b']));

  it.each(['1.5:2', 'a:2'])('reports the invalid bound in %s', (range) => {
    expect(() => parseFilterRange(range)).toThrow(
      `--filter-range must be specified in start:end format using zero-based indices, got: ${range}`,
    );
  });

  it('diagnoses unsafe integers', () =>
    expect(() => parseFilterRange('0:9007199254740992')).toThrow(
      '--filter-range bounds must be safe integers, got: 0:9007199254740992',
    ));

  it('invokes the empty-range adapter only when filtering excludes every item', () => {
    const error = new Error('adapter failed');
    const onEmpty = vi.fn(throwsValue(error));
    expect(filterByRange([], '1:', onEmpty)).toEqual([]);
    let thrown: unknown;
    try {
      filterByRange(['one'], '1:', onEmpty);
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBe(error);
    expect(onEmpty).toHaveBeenCalledExactlyOnceWith('1:', 1);
  });
});

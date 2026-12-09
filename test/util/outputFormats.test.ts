import { describe, expect, it } from 'vitest';
import { getOutputFileFormat, SUPPORTED_OUTPUT_FILE_FORMATS } from '../../src/util/outputFormats';

describe('outputFormats', () => {
  it('detects JUnit XML outputs by the full suffix', () => {
    expect(getOutputFileFormat('results.junit.xml')).toBe('junit.xml');
    expect(getOutputFileFormat('reports/ci.RESULTS.JUNIT.XML')).toBe('junit.xml');
  });

  it('keeps Promptfoo XML separate from JUnit XML routing', () => {
    expect(getOutputFileFormat('results.xml')).toBe('xml');
    expect(getOutputFileFormat('results.junit')).toBeUndefined();
  });

  it('advertises junit.xml as a supported output format', () => {
    expect(SUPPORTED_OUTPUT_FILE_FORMATS).toContain('junit.xml');
  });

  it('detects verdict JSON outputs by suffix or the bare verdict.json file name', () => {
    expect(getOutputFileFormat('results.verdict.json')).toBe('verdict.json');
    expect(getOutputFileFormat('reports/ci.RESULTS.VERDICT.JSON')).toBe('verdict.json');
    expect(getOutputFileFormat('verdict.json')).toBe('verdict.json');
    expect(getOutputFileFormat('reports/verdict.json')).toBe('verdict.json');
  });

  it('keeps plain JSON outputs separate from verdict JSON routing', () => {
    expect(getOutputFileFormat('results.json')).toBe('json');
    expect(getOutputFileFormat('my-verdict.json')).toBe('json');
  });

  it('advertises verdict.json as a supported output format', () => {
    expect(SUPPORTED_OUTPUT_FILE_FORMATS).toContain('verdict.json');
  });
});

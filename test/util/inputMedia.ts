import { execFileSync } from 'node:child_process';

import { expect } from 'vitest';
import { getConfiguredPythonPath, validatePythonPath } from '../../src/python/pythonUtils';

export function decode(uri: string, type: string) {
  const [mime, data] = uri.split(',');
  expect(mime).toBe('data:' + type + ';base64');
  return Buffer.from(data, 'base64');
}

// Read the actual ZIP parts so compressed and uncompressed DOCX files are both accepted.
export async function readWordParts(uri: string): Promise<Record<string, string>> {
  const data = decode(
    uri,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
  const configured = getConfiguredPythonPath();
  const python = await validatePythonPath(configured ?? 'python', Boolean(configured));
  const reader = [
    'import io, json, sys, zipfile, xml.etree.ElementTree as ET',
    'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as doc:',
    '    parts = {name: "".join(ET.fromstring(doc.read(name)).itertext()) for name in doc.namelist() if name.endswith(".xml")}',
    '    print(json.dumps(parts))',
  ].join('\n');
  return JSON.parse(execFileSync(python, ['-c', reader], { input: data, encoding: 'utf8' }));
}

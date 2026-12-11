import { expect, it } from 'vitest';
import { collectBlobHashes, extractBlobHashesFromValue } from '../../src/blobs/blobRefs';

const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const uri = (hash: string) => 'promptfoo://blob/' + hash;

it('collects distinct hashes from cyclic results, embedded links and structured references', () => {
  const text = 'first ' + uri(a.toUpperCase()) + ' next ' + uri(b);
  const c = 'c'.repeat(64);
  const result: Record<string, unknown> = {
    output: text,
    attachments: [{ hash: c.toUpperCase() }, { hash: 'short' }, null, 42, uri(a)],
  };
  result.parent = result;
  expect(collectBlobHashes(result)).toEqual(new Set([a, b, c]));
  expect(extractBlobHashesFromValue({ uri: text })).toEqual([a, b]);
});

it('includes links at the scan limit and scans oversized strings only when they begin with a link', () => {
  const buried = 'prefix ' + uri(a);
  const value = { output: [buried, uri(b) + ' trailing text'] };
  expect(collectBlobHashes(value, { maxDepth: 1 })).toEqual(new Set());
  expect(collectBlobHashes(value, { maxDepth: 2, maxStringLength: buried.length })).toEqual(
    new Set([a, b]),
  );
  expect(collectBlobHashes(value, { maxStringLength: buried.length - 1 })).toEqual(new Set([b]));
});

it('bounds traversal before descending a deeply nested caller value', () => {
  let node: unknown = uri(a);
  for (let i = 0; i < 50_000; i++) {
    node = { child: node };
  }
  expect(collectBlobHashes(node, { maxDepth: 64 })).toEqual(new Set());
});

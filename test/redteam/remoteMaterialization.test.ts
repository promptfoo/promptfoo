import { expect, it } from 'vitest';
import {
  assertRemoteMaterializationHandled,
  buildRemoteMaterializedInputVariables,
} from '../../src/redteam/remoteMaterialization';

it('merges partial server materialization, limiting raw fallback to declared text inputs', () => {
  const result = buildRemoteMaterializedInputVariables(
    {
      materializedVars: {
        report: 'data:application/pdf;base64,YQ==',
        subject: 'updated',
        hidden: 'remote override',
      },
      inputMaterialization: { report: { injectionPlacement: 'footer' } },
    },
    {
      report: 'raw report',
      attachment: 'raw image',
      subject: 'old',
      question: 'summarize',
      admin: 'local override',
    },
    {
      report: { description: 'Report', type: 'pdf' },
      attachment: { description: 'Attachment', type: 'image' },
      subject: 'Subject',
      question: { description: 'Question', type: 'text' },
    },
  );
  expect(result).toEqual({
    attackerProvidedVars: ['question'],
    vars: { report: 'data:application/pdf;base64,YQ==', subject: 'updated', question: 'summarize' },
    metadata: { report: { injectionPlacement: 'footer' } },
  });
});

it('retains parsed fallback when an untyped response only supplies metadata', () => {
  const metadata = { document: { injectionPlacement: 'comment' } };
  expect(
    buildRemoteMaterializedInputVariables({ inputMaterialization: metadata }, { document: 'raw' }),
  ).toEqual({ vars: { document: 'raw' }, metadata, attackerProvidedVars: ['document'] });
});

it('requires an explicit acknowledgment before using a remote multi-input response', () => {
  const operation = 'Plugin generation';
  expect(() => assertRemoteMaterializationHandled({ materializedVars: {} }, operation)).toThrow(
    /Plugin generation.*upgrade/i,
  );
  expect(() =>
    assertRemoteMaterializationHandled({ materializationHandled: true }, operation),
  ).not.toThrow();
});

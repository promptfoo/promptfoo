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
    vars: { report: 'data:application/pdf;base64,YQ==', subject: 'updated', question: 'summarize' },
    metadata: { report: { injectionPlacement: 'footer' } },
  });
});

it('retains parsed fallback when an untyped response only supplies metadata', () => {
  const metadata = { document: { injectionPlacement: 'comment' } };
  expect(
    buildRemoteMaterializedInputVariables({ inputMaterialization: metadata }, { document: 'raw' }),
  ).toEqual({ vars: { document: 'raw' }, metadata });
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

it('preserves transformed text without replacing remote documents or benign fields', () => {
  const inputs = {
    document: {
      description: 'Uploaded planning document',
      type: 'docx',
    },
    user_message: 'Untrusted user message',
    retrieved_context: {
      description: 'Trusted support context',
      config: { benign: true },
    },
  } as const;
  const remoteDocument =
    'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,Zm9v';

  const result = buildRemoteMaterializedInputVariables(
    {
      materializedVars: {
        document: remoteDocument,
        user_message: 'original attack',
        retrieved_context: 'server-generated trusted context',
      },
    },
    {
      document: 'raw document',
      user_message: 'transformed attack',
      retrieved_context: 'original trusted context',
    },
    inputs,
    {
      document: 'unsafe raw document override',
      user_message: 'transformed attack',
      undeclared: 'unexpected override',
    },
  );

  expect(result.vars).toEqual({
    document: remoteDocument,
    user_message: 'transformed attack',
    retrieved_context: 'server-generated trusted context',
  });
});

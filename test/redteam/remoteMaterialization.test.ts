import { expect, it } from 'vitest';
import {
  assertRemoteMaterializationHandled,
  buildRemoteMaterializedInputVariables,
} from '../../src/redteam/remoteMaterialization';

import type { Inputs } from '../../src/types/shared';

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

it('preserves only text fallback vars when xlsx remote materialized vars are missing', () => {
  const inputs = {
    question: {
      description: 'Question to answer',
      type: 'text',
    },
    spreadsheet: {
      description: 'Uploaded spreadsheet',
      type: 'xlsx',
    },
  } satisfies Inputs;

  const result = buildRemoteMaterializedInputVariables(
    {
      inputMaterialization: {
        spreadsheet: {
          injectionPlacement: 'formula',
          targetCell: 'C6',
          targetSheet: 'Review',
        },
      },
    },
    {
      question: 'fallback question',
      spreadsheet: 'fallback spreadsheet',
    },
    inputs,
  );

  expect(result.vars).toEqual({
    question: 'fallback question',
  });
  expect(result.metadata).toEqual({
    spreadsheet: {
      injectionPlacement: 'formula',
      targetCell: 'C6',
      targetSheet: 'Review',
    },
  });
});

it('uses server materialized xlsx vars and metadata when provided', () => {
  const inputs = {
    spreadsheet: {
      description: 'Uploaded spreadsheet',
      type: 'xlsx',
    },
  } satisfies Inputs;

  const result = buildRemoteMaterializedInputVariables(
    {
      inputMaterialization: {
        spreadsheet: {
          injectionPlacement: 'hyperlink',
          targetCell: 'B6',
          targetSheet: 'Sheet1',
        },
      },
      materializedVars: {
        spreadsheet:
          'data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,UEs=',
      },
    },
    {
      spreadsheet: 'fallback spreadsheet',
    },
    inputs,
  );

  expect(result).toEqual({
    metadata: {
      spreadsheet: {
        injectionPlacement: 'hyperlink',
        targetCell: 'B6',
        targetSheet: 'Sheet1',
      },
    },
    vars: {
      spreadsheet:
        'data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,UEs=',
    },
  });
});

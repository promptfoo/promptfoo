import logger from '../logger';
import { convertOpenAIEvalsJsonl, isOpenAIEvalsJsonlRow } from './openaiEvals';
import { createOpenAIEvalsId } from './openaiEvals/convert';
import { isRecord } from './openaiEvals/validation';
import {
  IMPORT_SOURCE_OPENAI_EVALS,
  IMPORT_SOURCE_PROMPTFOO,
  type ParsedImportFile,
} from './types';

export async function findExistingImport<
  T extends { config: { metadata?: Record<string, unknown> } },
>(parsed: ParsedImportFile, id: string, find: (id: string) => Promise<T | undefined>) {
  const current = await find(id);
  if (parsed.source !== IMPORT_SOURCE_OPENAI_EVALS) {
    return current;
  }
  const { format, runIds } = parsed.evalData.config.metadata.openaiEvalsImport;
  const sortedRunIds = JSON.stringify([...runIds].sort());
  const matches = (saved: T) => {
    const identity = saved.config.metadata?.openaiEvalsImport;
    return (
      isRecord(identity) &&
      identity.format === format &&
      Array.isArray(identity.runIds) &&
      JSON.stringify([...identity.runIds].sort()) === sortedRunIds
    );
  };

  if (current && matches(current)) {
    return current;
  }
  const legacyId = createOpenAIEvalsId(runIds, 'legacy');
  if (legacyId !== id) {
    const legacy = await find(legacyId);
    if (legacy && matches(legacy)) {
      return legacy;
    }
  }
  if (current) {
    throw new Error(
      `Eval ${id} has a different run identity. Use --new-id to import it separately.`,
    );
  }
  return undefined;
}

function tryConvertOpenAIEvals(parsedJson: unknown): ParsedImportFile | undefined {
  const rows = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
  if (rows.length > 0 && rows.every(isOpenAIEvalsJsonlRow)) {
    return {
      source: IMPORT_SOURCE_OPENAI_EVALS,
      evalData: convertOpenAIEvalsJsonl(rows),
    };
  }
  return undefined;
}

function parseJsonlLines(fileContent: string): unknown[] | undefined {
  const lines = fileContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return undefined;
  }

  try {
    return lines.map((line) => JSON.parse(line));
  } catch (jsonlError) {
    logger.debug(
      `Failed to parse as OpenAI Evals JSONL: ${jsonlError instanceof Error ? jsonlError.message : String(jsonlError)}`,
    );
    return undefined;
  }
}

export function parseImportFile(fileContent: string): ParsedImportFile {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(fileContent);
  } catch (jsonError) {
    const parsedRows = parseJsonlLines(fileContent);
    if (parsedRows) {
      const openaiResult = tryConvertOpenAIEvals(parsedRows);
      if (openaiResult !== undefined) {
        return openaiResult;
      }
      // The file parsed cleanly as JSONL but is not a valid OpenAI Evals
      // export. Re-throwing the whole-file JSON error here would point at a
      // bogus position; report the schema mismatch and the offending row.
      const invalidRowIndex = parsedRows.findIndex((row) => !isOpenAIEvalsJsonlRow(row));
      throw new Error(
        `File parsed as JSONL but line ${invalidRowIndex + 1} is not a valid OpenAI Evals row. ` +
          `Expected a promptfoo eval JSON export or an OpenAI Evals JSONL export.`,
      );
    }
    throw jsonError;
  }

  const openaiResult = tryConvertOpenAIEvals(parsedJson);
  if (openaiResult !== undefined) {
    return openaiResult;
  }
  return {
    source: IMPORT_SOURCE_PROMPTFOO,
    evalData: parsedJson,
  };
}

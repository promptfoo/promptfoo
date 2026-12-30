import type { EvaluateResult, EvaluateTableOutput, EvaluateTableRow, Vars } from '../types/index';

export function formatOutputText(output: unknown): string {
  if (output == null) {
    return '';
  }
  return typeof output === 'object' ? JSON.stringify(output) : String(output);
}

function getTableCellText(result: Pick<EvaluateResult, 'response' | 'error' | 'testCase'>) {
  if (result.error && !result.testCase.assert) {
    return result.error;
  }
  return formatOutputText(result.response?.output) || result.error || '';
}

function getTableCellMedia(result: Pick<EvaluateResult, 'response'>) {
  return {
    audio: result.response?.audio
      ? {
          id: result.response.audio.id,
          expiresAt: result.response.audio.expiresAt,
          data: result.response.audio.data,
          blobRef: result.response.audio.blobRef,
          transcript: result.response.audio.transcript,
          format: result.response.audio.format,
          sampleRate: result.response.audio.sampleRate,
          channels: result.response.audio.channels,
          duration: result.response.audio.duration,
        }
      : undefined,
    video: result.response?.video
      ? {
          id: result.response.video.id,
          blobRef: result.response.video.blobRef,
          storageRef: result.response.video.storageRef,
          url: result.response.video.url,
          format: result.response.video.format,
          size: result.response.video.size,
          duration: result.response.video.duration,
          thumbnail: result.response.video.thumbnail,
          spritesheet: result.response.video.spritesheet,
          model: result.response.video.model,
          aspectRatio: result.response.video.aspectRatio,
          resolution: result.response.video.resolution,
        }
      : undefined,
    images: result.response?.images?.map((img) => ({
      data: img.data,
      blobRef: img.blobRef,
      mimeType: img.mimeType,
    })),
  };
}

function tableCell(result: Omit<EvaluateResult, 'vars' | 'description'>): EvaluateTableOutput {
  return {
    ...result,
    id: result.id || `${result.testIdx}-${result.promptIdx}`,
    text: getTableCellText(result),
    prompt: result.prompt.raw,
    provider: result.provider?.label || result.provider?.id || 'unknown provider',
    pass: result.success,
    cost: result.cost || 0,
    ...getTableCellMedia(result),
  };
}

// Multi-turn strategies may report one ID per turn. Empty lists must not mask
// a single ID, and an absent provider must not mask a later provider's ID.
export function sessionFromMetadata(cell?: { metadata?: Record<string, unknown> }) {
  const ids = cell?.metadata?.sessionIds;
  const multiple = Array.isArray(ids) && ids.filter((id) => id != null && id !== '').join('\n');
  return multiple || formatOutputText(cell?.metadata?.sessionId);
}

function tableVariables(
  row: EvaluateTableRow,
  names: string[],
  vars: Vars | undefined = row.test.vars,
  indent?: number,
) {
  return names.map((name) => {
    const value =
      vars && Object.prototype.hasOwnProperty.call(vars, name) ? (vars[name] ?? '') : '';
    if (name === 'sessionId' && value === '') {
      for (const cell of row.outputs) {
        const session = sessionFromMetadata(cell);
        if (session) {
          return session;
        }
      }
    }
    return typeof value === 'string' ? value : JSON.stringify(value, null, indent);
  });
}

export function buildTableRows(
  results: (Omit<EvaluateResult, 'vars' | 'description'> & { description?: string | null })[],
  vars: string[],
  promptCount: number,
  { display, pendingHeaders }: { display?: Map<number, Vars>; pendingHeaders?: boolean } = {},
): Map<number, EvaluateTableRow> {
  // Stored pages and older reports can lack prompt headers. Grow only the affected
  // row and cap undeclared columns at the spreadsheet limit (16,384).
  const limit = pendingHeaders || promptCount === 0 ? Math.max(promptCount, 16_384) : promptCount;
  const rows = new Map<number, EvaluateTableRow>();
  for (const result of results) {
    let row = rows.get(result.testIdx);
    if (!row) {
      row = {
        description: result.description || undefined,
        outputs: new Array(promptCount),
        vars: [],
        test: result.testCase,
        testIdx: result.testIdx,
      };
      rows.set(result.testIdx, row);
    }
    if (!Number.isInteger(result.promptIdx) || result.promptIdx < 0 || result.promptIdx >= limit) {
      throw new Error(`Invalid prompt index ${result.promptIdx} for ${limit} columns`);
    }
    row.outputs[result.promptIdx] = tableCell(result);
  }
  for (const row of rows.values()) {
    row.vars = tableVariables(row, vars, display?.get(row.testIdx), display ? 2 : undefined);
  }
  return rows;
}

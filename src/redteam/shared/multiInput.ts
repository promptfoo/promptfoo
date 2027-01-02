import { isRecord } from '../remoteGenerationContext';

/** Only a JSON object can supply the named variables of a multi-input prompt. */
export function parseMultiInputPrompt(prompt: string): Record<string, unknown> | undefined {
  try {
    const fields: unknown = JSON.parse(prompt);
    return isRecord(fields) ? fields : undefined;
  } catch {
    return undefined;
  }
}

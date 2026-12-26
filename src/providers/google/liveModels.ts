import { GEMINI_LIVE_TRANSCRIPTION_MODELS } from './transcription';

// Keep routing independent of the Live client.
export const GEMINI_LIVE_1_MODEL = 'gemini-live-1';
export const GEMINI_4_LIVE_MODEL = 'gemini-4-live';
export const GEMINI_4_LIVE_TRANSLATE_MODEL = 'gemini-4-live-translate';
export const GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL = 'gemini-3.5-live-translate-preview';

export function isLiveTranslateModel(modelName: string): boolean {
  return (
    modelName === GEMINI_4_LIVE_TRANSLATE_MODEL || modelName === GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL
  );
}

export function isUnifiedLiveModel(modelName: string): boolean {
  return modelName === GEMINI_4_LIVE_MODEL || modelName === GEMINI_LIVE_1_MODEL;
}

export function isLiveOnlyModel(modelName: string): boolean {
  return (
    isUnifiedLiveModel(modelName) ||
    isLiveTranslateModel(modelName) ||
    GEMINI_LIVE_TRANSCRIPTION_MODELS.has(modelName) ||
    modelName.startsWith('gemini-robotics-er-2-streaming-')
  );
}

export function getLiveModelRouteError(modelName: string, service?: string): string | undefined {
  if (service === 'live' || !isLiveOnlyModel(modelName)) {
    return undefined;
  }
  if (GEMINI_LIVE_TRANSCRIPTION_MODELS.has(modelName)) {
    return `Model "${modelName}" requires google:live:${modelName} or vertex:live:${modelName}.`;
  }
  return `Model "${modelName}" requires the Gemini Live API. Use google:live:${modelName}.`;
}

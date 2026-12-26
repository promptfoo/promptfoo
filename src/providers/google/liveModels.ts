import { GEMINI_LIVE_TRANSCRIPTION_MODELS } from './transcription';

// Keep routing independent of the Live client.
export const GEMINI_4_LIVE_MODEL = 'gemini-4-live';
export const GEMINI_4_LIVE_TRANSLATE_MODEL = 'gemini-4-live-translate';
export const GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL = 'gemini-3.5-live-translate-preview';
export const GEMINI_LIVE_DUPLEX_MODEL = 'gemini-live-duplex-1';

export function isLiveTranslateModel(modelName: string): boolean {
  return (
    modelName === GEMINI_4_LIVE_TRANSLATE_MODEL || modelName === GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL
  );
}

export function isLiveOnlyModel(modelName: string): boolean {
  return (
    modelName === GEMINI_4_LIVE_MODEL ||
    isLiveTranslateModel(modelName) ||
    modelName === GEMINI_LIVE_DUPLEX_MODEL ||
    GEMINI_LIVE_TRANSCRIPTION_MODELS.has(modelName) ||
    modelName.startsWith('gemini-robotics-er-2-streaming-')
  );
}

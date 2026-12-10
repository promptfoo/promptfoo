// Keep this module dependency-free. Provider routing runs before the Live client is loaded.
export const GEMINI_4_LIVE_MODEL = 'gemini-4-live';
export const GEMINI_4_LIVE_TRANSLATE_MODEL = 'gemini-4-live-translate';
export const GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL = 'gemini-3.5-live-translate-preview';

export function isLiveTranslateModel(modelName: string): boolean {
  return (
    modelName === GEMINI_4_LIVE_TRANSLATE_MODEL || modelName === GEMINI_LIVE_TRANSLATE_PREVIEW_MODEL
  );
}

export const GEMINI_FILE_TRANSCRIPTION_MODELS = new Set([
  'gemini-3.5-transcribe',
  'gemini-transcribe-1',
]);

export const GEMINI_LIVE_TRANSCRIPTION_MODELS = new Set([
  'gemini-3.5-transcribe-live',
  'gemini-transcribe-live-1',
]);

// https://docs.cloud.google.com/gemini/platform/models/gemini/transcribe-1
export function isGeminiTranscribe1(model: string): boolean {
  return model === 'gemini-transcribe-1' || model === 'gemini-transcribe-live-1';
}

export function getTranscriptionRegionError(model: string, region: string): string | undefined {
  if (isGeminiTranscribe1(model) && region !== 'us' && region !== 'eu') {
    return `Vertex ${model} requires region "us" or "eu".`;
  }
  return undefined;
}

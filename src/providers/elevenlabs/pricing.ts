import type { STTModel, STTResponse } from './stt/types';
import type { TTSModel } from './tts/types';

// USD list prices from https://elevenlabs.io/pricing/api
const PER_THOUSAND_CHARACTERS: Record<TTSModel, number | undefined> = {
  eleven_v4: 0.08,
  eleven_v3: 0.08,
  eleven_multilingual_v2: 0.08,
  eleven_flash_v2: 0.04,
  eleven_flash_v2_5: 0.04,
  eleven_turbo_v2: 0.04,
  eleven_turbo_v2_5: 0.04,
  eleven_monolingual_v1: undefined,
};

const PER_HOUR: Record<STTModel, number | undefined> = {
  scribe_v3: 0.2,
  scribe_v2: 0.2,
  scribe_v2_medical: 0.2,
  scribe_v1: undefined,
};

export const ISOLATION_PER_MINUTE = 0.12;
export const AGENT_PER_MINUTE = 0.08;

export function synthesisCost(model: TTSModel, characters: number) {
  const rate = PER_THOUSAND_CHARACTERS[model];
  return typeof rate === 'number' ? (characters * rate) / 1000 : undefined;
}

export function transcriptionCost(model: STTModel | undefined, response: STTResponse) {
  const rate = model && PER_HOUR[model];
  const seconds =
    response.audio_duration_secs ??
    (typeof response.duration_ms === 'number' ? response.duration_ms / 1000 : undefined);
  if (
    typeof rate === 'number' &&
    typeof seconds === 'number' &&
    Number.isFinite(seconds) &&
    seconds >= 0
  ) {
    return (seconds * rate) / 3600;
  }
}

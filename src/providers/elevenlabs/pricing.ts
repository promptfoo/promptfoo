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

function price(rate: number | undefined, units: number | null | undefined, scale: number) {
  if (typeof rate === 'number' && units != null && Number.isFinite(units) && units >= 0) {
    return (units * rate) / scale;
  }
}

export function synthesisCost(model: TTSModel, characters: number) {
  return price(PER_THOUSAND_CHARACTERS[model], characters, 1000);
}

export function transcriptionCost(model: STTModel | undefined, response: STTResponse) {
  const rate = model && PER_HOUR[model];
  return (
    price(rate, response.audio_duration_secs, 3600) ?? price(rate, response.duration_ms, 3_600_000)
  );
}

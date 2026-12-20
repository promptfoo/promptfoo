/**
 * Cost tracking for ElevenLabs API usage
 */

export interface CostBreakdown {
  capability: 'tts' | 'stt' | 'isolation' | 'agent';
  operation: string;
  units: number;
  unitType: 'characters' | 'seconds' | 'minutes';
  estimatedCost: number;
  currency: 'USD';
  timestamp: Date;
  metadata?: Record<string, any>;
}

export interface CostSummary {
  totalCost: number;
  breakdown: CostBreakdown[];
  byCapability: Record<string, number>;
}

/**
 * Tracks cost for all ElevenLabs API operations
 */
export class CostTracker {
  private costs: CostBreakdown[] = [];

  /**
   * List prices from https://elevenlabs.io/pricing/api (December 2026)
   * These are estimates - actual costs may vary by subscription tier
   */
  static readonly PRICING = {
    tts: {
      charactersPerDollar: 12_500, // $0.08 per thousand characters
      fastCharactersPerDollar: 25_000, // $0.04 per thousand characters
    },
    stt: {
      secondsPerDollar: 18_000, // $0.20 per hour of batch transcription
    },
    isolation: {
      secondsPerDollar: 500, // $0.12 per minute
    },
    agent: {
      minutesPerDollar: 12.5, // $0.08 per minute of Speech Engine
      setupMultiplier: 1.0, // Setup/simulation doesn't have additional cost
    },
  };

  /**
   * Track TTS (Text-to-Speech) costs
   */
  trackTTS(characters: number, metadata?: Record<string, any>): number | undefined {
    // Don't charge for cached responses
    if (metadata?.cacheHit) {
      return 0;
    }

    const model = metadata?.modelId ?? 'eleven_multilingual_v2';
    const { charactersPerDollar, fastCharactersPerDollar } = CostTracker.PRICING.tts;
    let cost: number;
    switch (model) {
      case 'eleven_v4':
      case 'eleven_v3':
      case 'eleven_multilingual_v2':
        cost = characters / charactersPerDollar;
        break;
      case 'eleven_turbo_v2':
      case 'eleven_turbo_v2_5':
      case 'eleven_flash_v2':
      case 'eleven_flash_v2_5':
        cost = characters / fastCharactersPerDollar;
        break;
      default:
        return undefined;
    }

    this.costs.push({
      capability: 'tts',
      operation: 'text-to-speech',
      units: characters,
      unitType: 'characters',
      estimatedCost: cost,
      currency: 'USD',
      timestamp: new Date(),
      metadata,
    });

    return cost;
  }

  /**
   * Track STT (Speech-to-Text) costs
   */
  trackSTT(durationSeconds: number, metadata?: Record<string, any>): number | undefined {
    const isolation = metadata?.operation === 'audio_isolation';
    const model = metadata?.modelId ?? 'scribe_v2';
    if (!isolation && !['scribe_v2', 'scribe_v2_medical', 'scribe_v3'].includes(model)) {
      return undefined;
    }
    const capability = isolation ? 'isolation' : 'stt';
    const cost = durationSeconds / CostTracker.PRICING[capability].secondsPerDollar;

    this.costs.push({
      capability,
      operation: isolation ? 'audio-isolation' : 'speech-to-text',
      units: durationSeconds,
      unitType: 'seconds',
      estimatedCost: cost,
      currency: 'USD',
      timestamp: new Date(),
      metadata,
    });

    return cost;
  }

  /**
   * Track Agent conversation costs
   */
  trackAgent(
    durationMinutes: number,
    isSetup: boolean = true,
    metadata?: Record<string, any>,
  ): number {
    let cost = durationMinutes / CostTracker.PRICING.agent.minutesPerDollar;

    // Apply setup multiplier if applicable
    if (isSetup) {
      cost *= CostTracker.PRICING.agent.setupMultiplier;
    }

    this.costs.push({
      capability: 'agent',
      operation: isSetup ? 'agent-simulation' : 'agent-conversation',
      units: durationMinutes,
      unitType: 'minutes',
      estimatedCost: cost,
      currency: 'USD',
      timestamp: new Date(),
      metadata: {
        ...metadata,
        isSetup,
      },
    });

    return cost;
  }

  /**
   * Get summary of all tracked costs
   */
  getSummary(): CostSummary {
    const byCapability: CostSummary['byCapability'] = {};

    for (const cost of this.costs) {
      if (!byCapability[cost.capability]) {
        byCapability[cost.capability] = 0;
      }
      byCapability[cost.capability]! += cost.estimatedCost;
    }

    return {
      totalCost: this.costs.reduce((sum, c) => sum + c.estimatedCost, 0),
      breakdown: this.costs,
      byCapability,
    };
  }

  /**
   * Reset all cost tracking
   */
  reset(): void {
    this.costs = [];
  }

  /**
   * Get detailed breakdown of all costs
   */
  getBreakdown(): CostBreakdown[] {
    return [...this.costs];
  }
}

import { isErrorResult } from './promptMetrics';

import type {
  RepeatStabilityConfidenceInterval,
  RepeatStabilityGroup,
  RepeatStabilitySummary,
} from '../../types/index';

const WILSON_Z_95 = 1.959963984540054;

export function getWilsonScoreInterval(
  passed: number,
  total: number,
): RepeatStabilityConfidenceInterval | undefined {
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(passed) ||
    total <= 0 ||
    passed < 0 ||
    passed > total
  ) {
    return undefined;
  }

  const proportion = passed / total;
  const zSquared = WILSON_Z_95 ** 2;
  const denominator = 1 + zSquared / total;
  const center = (proportion + zSquared / (2 * total)) / denominator;
  const margin =
    (WILSON_Z_95 / denominator) *
    Math.sqrt((proportion * (1 - proportion)) / total + zSquared / (4 * total ** 2));

  return {
    confidenceLevel: 0.95,
    lower: passed === 0 ? 0 : Math.max(0, center - margin),
    upper: passed === total ? 1 : Math.min(1, center + margin),
  };
}

interface RepeatStabilityGradingResult {
  metadata?: { cachedResponse?: boolean };
  componentResults?: RepeatStabilityGradingResult[] | null;
}

interface RepeatStabilityResult {
  description?: string | null;
  failureReason: number;
  gradingResult?: RepeatStabilityGradingResult | null;
  prompt: { label?: string };
  promptIdx: number;
  provider: { id?: string; label?: string };
  repeatGroupId?: string;
  repeatIndex?: number;
  response?: { cached?: boolean };
  success: boolean;
  testCase: { description?: string };
}

type MutableRepeatStabilityGroup = Omit<RepeatStabilityGroup, 'unstable'>;

function isCachedResult(result: RepeatStabilityResult): boolean {
  if (result.response?.cached === true) {
    return true;
  }
  if (!result.gradingResult) {
    return false;
  }

  // Mixed aggregates can retain cached components without being fully cached themselves.
  const pending = [result.gradingResult];
  const visited = new Set<RepeatStabilityGradingResult>();
  for (let index = 0; index < pending.length; index++) {
    const gradingResult = pending[index];
    if (!gradingResult || typeof gradingResult !== 'object' || visited.has(gradingResult)) {
      continue;
    }
    visited.add(gradingResult);
    if (gradingResult.metadata?.cachedResponse === true) {
      return true;
    }
    const components = gradingResult.componentResults;
    if (Array.isArray(components)) {
      for (let childIndex = 0; childIndex < components.length; childIndex++) {
        pending.push(components[childIndex]);
      }
    }
  }
  return false;
}

function getGroupKey(result: RepeatStabilityResult): string {
  return JSON.stringify([
    result.repeatGroupId,
    result.promptIdx,
    result.provider.id,
    result.provider.label,
  ]);
}

export class RepeatStabilityCalculator {
  private groups = new Map<string, MutableRepeatStabilityGroup>();

  addResults(results: Iterable<RepeatStabilityResult>): void {
    for (const result of results) {
      this.addResult(result);
    }
  }

  addResult(result: RepeatStabilityResult): void {
    if (
      !result.repeatGroupId ||
      result.repeatIndex === undefined ||
      !Number.isInteger(result.repeatIndex) ||
      result.repeatIndex < 0
    ) {
      return;
    }

    const key = getGroupKey(result);
    const group = this.groups.get(key) ?? {
      repeatGroupId: result.repeatGroupId,
      promptIdx: result.promptIdx,
      provider: { id: result.provider.id, label: result.provider.label },
      description: result.description ?? result.testCase.description,
      promptLabel: result.prompt.label,
      repetitions: 0,
      passed: 0,
      failed: 0,
      errors: 0,
      cached: 0,
    };

    group.repetitions++;
    if (isCachedResult(result)) {
      group.cached++;
    }
    if (isErrorResult(result)) {
      group.errors++;
    } else if (result.success) {
      group.passed++;
    } else {
      group.failed++;
    }
    this.groups.set(key, group);
  }

  getSummary(): RepeatStabilitySummary | undefined {
    if (this.groups.size === 0) {
      return undefined;
    }

    const groups = Array.from(this.groups.values(), (group): RepeatStabilityGroup => {
      const scored = group.passed + group.failed;
      return {
        ...group,
        unstable: group.passed > 0 && group.failed > 0,
        ...(scored > 0 && { passRate: group.passed / scored }),
        ...(scored > 0 &&
          group.cached === 0 && {
            passRateConfidenceInterval: getWilsonScoreInterval(group.passed, scored),
          }),
      };
    });

    groups.sort(
      (a, b) =>
        a.repeatGroupId.localeCompare(b.repeatGroupId) ||
        a.promptIdx - b.promptIdx ||
        (a.provider.id ?? '').localeCompare(b.provider.id ?? '') ||
        (a.provider.label ?? '').localeCompare(b.provider.label ?? ''),
    );

    return {
      totalGroups: groups.length,
      unstableGroups: groups.filter((group) => group.unstable).length,
      groupsWithErrors: groups.filter((group) => group.errors > 0).length,
      cachedResults: groups.reduce((total, group) => total + group.cached, 0),
      groups,
    };
  }
}

export function calculateRepeatStability(
  results: Iterable<RepeatStabilityResult>,
): RepeatStabilitySummary | undefined {
  const calculator = new RepeatStabilityCalculator();
  calculator.addResults(results);
  return calculator.getSummary();
}

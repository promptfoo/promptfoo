import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';
import { keyedObject, sameKeys } from './decisionSchema';
import { calculateOpenRouterResponseCost, getOpenRouterBillingMetadata } from './openrouterBilling';
import { getResponsesTokenUsage } from './responses/processor';

import type { OpenAiSharedOptions } from './openai/types';

// https://openrouter.ai/docs/guides/features/decisions
function named<T>(value: z.ZodType<T>) {
  return keyedObject(z.string().regex(/\S/), value).refine(
    (obj) => Object.keys(obj).length > 0,
    'Expected a nonempty named object',
  );
}

const probability = z.number().min(0).max(1);
const jsonObject = z.record(z.string(), z.json());
// Check native JSON without rebuilding it. Nested keys in state are part of the input.
function isJson(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value !== 'object') {
    return Number.isFinite(value);
  }
  return (
    depth < 64 &&
    (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value))) &&
    Object.values(value).every((item) => isJson(item, depth + 1))
  );
}

const content = z.custom<string | Record<string, unknown> | unknown[]>(
  (value) =>
    typeof value === 'string' || (value !== null && typeof value === 'object' && isJson(value)),
  'Expected a string, JSON object, or JSON array nested at most 64 levels',
);
const instructions = content.nullish();
const stringTypes = ['extract_text', 'extract_date', 'extract_time', 'extract_datetime'] as const;
const numberTypes = ['extract_number', 'extract_duration'] as const;
const stringLists = ['multi_extract_text', 'multi_extract_date'] as const;
const simpleCriteria = z.strictObject({
  unit: z.string().optional(),
  null_threshold: probability.optional(),
});
const numberOrDate = z.union([z.number(), z.string()]);
const bounds = simpleCriteria.extend({
  min: numberOrDate,
  max: numberOrDate,
  step: z.union([z.number().positive(), z.enum(['month', 'year'])]).optional(),
  scale: z.enum(['linear', 'log']).optional(),
});
function extraction<T extends z.ZodType, C extends z.ZodType>(type: T, criteria: C) {
  return z.strictObject({ type, instructions: z.string().optional(), criteria });
}

const question = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.enum(['noul', 'predicate']),
    instructions,
    criteria: z.strictObject({ true: instructions, false: instructions }).optional(),
  }),
  z.strictObject({
    type: z.enum(['choice', 'multi_choice']),
    instructions,
    criteria: named(content.nullable()),
  }),
  z.strictObject({ type: z.literal('score'), instructions, criteria: z.array(content).min(1) }),
  z.strictObject({ type: z.literal('box'), instructions: content }),
  extraction(z.enum([...stringTypes, ...stringLists]), simpleCriteria.optional()),
  extraction(
    z.enum([...numberTypes, 'multi_extract_number']),
    simpleCriteria
      .extend({
        integer: z.boolean().optional(),
        decimals: z.number().int().min(0).max(6).optional(),
      })
      .optional(),
  ),
  extraction(z.literal('extract_estimate'), bounds),
  extraction(
    z.literal('extract_forecast'),
    bounds.extend({
      horizon: z.number().int().min(1).max(64),
      interval: z.enum(['step', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']),
    }),
  ),
]);

const asset = z.strictObject({
  type: z.enum(['image', 'document']).optional(),
  format: z.enum(['png', 'jpg', 'jpeg', 'webp', 'pdf']),
  data_base64: z.base64().min(1),
});

export const requestSchema = z
  .strictObject({
    model: z.string().trim().min(1),
    state: content.optional(),
    questions: named(question),
    assets: named(asset).optional(),
    reference_date: z.iso.date().optional(),
    provider: jsonObject.optional(),
    session_id: z.string().max(256).optional(),
    trace: jsonObject.optional(),
    user: z.string().max(256).optional(),
  })
  .refine(
    ({ state, assets, questions }) =>
      state !== undefined ||
      (assets && Object.values(questions).every(({ type }) => type.includes('extract_'))),
    'State is required except for extraction from assets',
  );

// Keep optional evidence and extraction details returned by different endpoints.
const confidence = probability.optional();
const distribution = { confidence, probabilities: named(probability).optional() };
function extracted<T extends z.ZodType, V extends z.ZodType>(type: T, value: V) {
  return z.looseObject({
    type,
    value: value.nullable(),
    confidence,
    p_null: probability.optional(),
  });
}
const answer = z.discriminatedUnion('type', [
  z.object({ type: z.literal('refusal') }),
  z.looseObject({ type: z.literal('noul'), noul: probability, confidence }),
  z.looseObject({ type: z.literal('choice'), choice: z.string(), ...distribution }),
  z.looseObject({ type: z.literal('multi_choice'), choices: z.array(z.string()), ...distribution }),
  z.looseObject({
    type: z.literal('score'),
    score: z.number().nonnegative(),
    legend: named(content).optional(),
    ...distribution,
  }),
  z.looseObject({
    type: z.literal('box'),
    confidence,
    box: z
      .object({ top: probability, bottom: probability, left: probability, right: probability })
      .refine(({ top, bottom, left, right }) => top <= bottom && left <= right),
  }),
  extracted(z.enum(stringTypes), z.string()),
  extracted(z.enum(numberTypes), z.number()),
  extracted(z.enum(stringLists), z.array(z.string())),
  extracted(z.literal('multi_extract_number'), z.array(z.number())),
  extracted(z.literal('extract_estimate'), numberOrDate),
  extracted(z.literal('extract_forecast'), z.array(numberOrDate)),
]);
const answersSchema = named(answer);

// Allow rounded probabilities, as on the native OpenAI Decisions route.
const tolerance = 0.01 + 1e-12;

function validDistribution(criteria: object, probabilities?: Record<string, number>) {
  if (!probabilities) {
    return true;
  }
  const sum = Object.values(probabilities).reduce((total, p) => total + p, 0);
  return sameKeys(criteria, probabilities) && Math.abs(sum - 1) <= tolerance;
}

function matches(q: z.infer<typeof question>, a: z.infer<typeof answer>): boolean {
  if (a.type === 'refusal') {
    return true;
  }
  if (a.type === 'choice' && q.type === 'choice') {
    const { choice, probabilities } = a;
    return (
      Object.prototype.hasOwnProperty.call(q.criteria, choice) &&
      validDistribution(q.criteria, probabilities) &&
      (!probabilities ||
        Object.values(probabilities).every((p) => p <= probabilities[choice] + tolerance))
    );
  }
  if (a.type === 'multi_choice' && q.type === 'multi_choice') {
    // Labels are independent, so the probabilities don't have to sum to one.
    return (
      (!a.probabilities || sameKeys(q.criteria, a.probabilities)) &&
      new Set(a.choices).size === a.choices.length &&
      a.choices.every((choice) => Object.prototype.hasOwnProperty.call(q.criteria, choice))
    );
  }
  if (a.type === 'score' && q.type === 'score') {
    const top = q.criteria.length - 1;
    if (a.score > top || (a.legend && !isDeepStrictEqual(a.legend, { ...q.criteria }))) {
      return false;
    }
    const { probabilities } = a;
    if (!probabilities) {
      return true;
    }
    const expected = q.criteria.reduce<number>((sum, _, i) => sum + i * probabilities[i], 0);
    return (
      validDistribution(q.criteria, probabilities) &&
      Math.abs(a.score - expected) <= tolerance * top
    );
  }
  if (a.type === 'extract_forecast' && q.type === 'extract_forecast') {
    return a.value === null || a.value.length === q.criteria.horizon;
  }
  return a.type === (q.type === 'predicate' ? 'noul' : q.type);
}

type Questions = z.infer<typeof requestSchema>['questions'];

export function parseAnswers(questions: Questions, data: unknown) {
  const parsed = answersSchema.safeParse(data);
  if (
    parsed.success &&
    sameKeys(questions, parsed.data) &&
    Object.entries(questions).every(([key, q]) => matches(q, parsed.data[key]))
  ) {
    return parsed.data;
  }
  return undefined;
}

const tokenCount = z.number().int().nonnegative();
const responseSchema = z.object({
  model: z.string().min(1),
  usage: z.object({
    cost: z.unknown().optional(),
    cost_details: z.unknown().optional(),
    is_byok: z.boolean().optional(),
    input_tokens: tokenCount,
    output_tokens: tokenCount,
    input_tokens_details: z.object({ cached_tokens: tokenCount.optional() }).optional(),
  }),
  truncated: z.boolean().optional(),
  answers: z.unknown(),
});

export function parseDecisionResponse(
  data: unknown,
  questions: Questions,
  config: OpenAiSharedOptions,
  latencyMs?: number,
) {
  const parsed = responseSchema.safeParse(data);
  if (!parsed.success) {
    return { error: 'Invalid OpenRouter Decisions response or token usage.' };
  }
  const response = parsed.data;
  // Preserve usage and charges even when the answer can't be graded.
  const result = {
    tokenUsage: getResponsesTokenUsage(response, false),
    cost: calculateOpenRouterResponseCost(response, config, 'responses'),
    metadata: { model: response.model, ...getOpenRouterBillingMetadata(response) },
    latencyMs,
  };
  if (response.truncated) {
    return { ...result, error: 'OpenRouter Decisions truncated the state. Shorten the input.' };
  }
  const output = parseAnswers(questions, response.answers);
  if (!output) {
    return { ...result, error: 'Invalid OpenRouter Decisions answers for the questions.' };
  }
  const refused = Object.values(output).every((answer) => answer.type === 'refusal');
  return { ...result, output, ...(refused && { isRefusal: true }) };
}

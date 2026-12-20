import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

// https://openrouter.ai/docs/guides/features/decisions
// Keep names such as "__proto__" as own data properties, even in probability maps.
function named<T>(value: z.ZodType<T>) {
  return z
    .preprocess(
      (input) =>
        input && typeof input === 'object' && !Array.isArray(input)
          ? new Map(Object.entries(input))
          : undefined,
      z.map(z.string().regex(/\S/), value),
    )
    .refine((entries) => entries.size > 0, 'Expected a nonempty named object')
    .transform((entries) => Object.fromEntries(entries));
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
const valueInstructions = z.string().optional();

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
  z.strictObject({
    type: z.enum([...stringTypes, ...stringLists]),
    instructions: valueInstructions,
    criteria: simpleCriteria.optional(),
  }),
  z.strictObject({
    type: z.enum([...numberTypes, 'multi_extract_number']),
    instructions: valueInstructions,
    criteria: simpleCriteria
      .extend({
        integer: z.boolean().optional(),
        decimals: z.number().int().min(0).max(6).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    type: z.literal('extract_estimate'),
    instructions: valueInstructions,
    criteria: bounds,
  }),
  z.strictObject({
    type: z.literal('extract_forecast'),
    instructions: valueInstructions,
    criteria: bounds.extend({
      horizon: z.number().int().min(1).max(64),
      interval: z.enum(['step', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']),
    }),
  }),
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
const extracted = { confidence, p_null: probability.optional() };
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
  z.looseObject({ type: z.enum(stringTypes), value: z.string().nullable(), ...extracted }),
  z.looseObject({ type: z.enum(numberTypes), value: z.number().nullable(), ...extracted }),
  z.looseObject({ type: z.enum(stringLists), value: z.array(z.string()).nullable(), ...extracted }),
  z.looseObject({
    type: z.literal('multi_extract_number'),
    value: z.array(z.number()).nullable(),
    ...extracted,
  }),
  z.looseObject({
    type: z.literal('extract_estimate'),
    value: numberOrDate.nullable(),
    ...extracted,
  }),
  z.looseObject({
    type: z.literal('extract_forecast'),
    value: z.array(numberOrDate).nullable(),
    ...extracted,
  }),
]);
const answersSchema = named(answer);

function sameKeys(a: object, b: object) {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(b, k))
  );
}

// Allow rounded probabilities, as on the native OpenAI Decisions route.
const tolerance = 0.01 + 1e-12;

function matches(q: z.infer<typeof question>, a: z.infer<typeof answer>): boolean {
  if (a.type === 'refusal') {
    return true;
  }
  if (a.type !== (q.type === 'predicate' ? 'noul' : q.type)) {
    return false;
  }
  if (q.type === 'extract_forecast' && a.type === 'extract_forecast' && a.value !== null) {
    return a.value.length === q.criteria.horizon;
  }
  if (a.type !== 'choice' && a.type !== 'multi_choice' && a.type !== 'score') {
    return true;
  }
  if (q.type !== 'choice' && q.type !== 'multi_choice' && q.type !== 'score') {
    return false;
  }
  const probabilities = a.probabilities;
  if (probabilities) {
    if (!sameKeys(q.criteria, probabilities)) {
      return false;
    }
    const sum = Object.values(probabilities).reduce((total, p) => total + p, 0);
    if (a.type !== 'multi_choice' && Math.abs(sum - 1) > tolerance) {
      return false;
    }
  }
  if (a.type === 'choice') {
    return (
      Object.prototype.hasOwnProperty.call(q.criteria, a.choice) &&
      (!probabilities ||
        Object.values(probabilities).every((p) => p <= probabilities[a.choice] + tolerance))
    );
  }
  if (a.type === 'multi_choice') {
    return (
      new Set(a.choices).size === a.choices.length &&
      a.choices.every((choice) => Object.prototype.hasOwnProperty.call(q.criteria, choice))
    );
  }
  if (q.type !== 'score' || a.score > q.criteria.length - 1) {
    return false;
  }
  if (a.legend && !isDeepStrictEqual(a.legend, { ...q.criteria })) {
    return false;
  }
  if (probabilities) {
    const expected = q.criteria.reduce<number>((sum, _, i) => sum + i * probabilities[i], 0);
    return Math.abs(a.score - expected) <= tolerance * (q.criteria.length - 1);
  }
  return true;
}

export function parseAnswers(questions: z.infer<typeof requestSchema>['questions'], data: unknown) {
  const answers = answersSchema.parse(data);
  if (
    !sameKeys(questions, answers) ||
    !Object.entries(questions).every(([key, q]) => matches(q, answers[key]))
  ) {
    throw new Error('OpenRouter Decisions answers do not match the questions');
  }
  return answers;
}

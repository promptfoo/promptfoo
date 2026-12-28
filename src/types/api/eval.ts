import { z } from 'zod';
import { EVAL_TABLE_MAX_PAGE_SIZE } from '../evalConstants';
import { EvalResultsFilterMode, EvaluateOptionsSchema, TestSuiteConfigSchema } from '../index';
import { EmailSchema, MessageResponseSchema } from './common';

/** Eval ID parameter schema. */
export const EvalIdParamSchema = z.object({
  id: z.string().min(1),
});

/** Eval ID with stricter validation for metadata endpoints. */
export const EvalIdStrictParamSchema = z.object({
  id: z.string().min(3).max(128),
});

export type EvalIdParam = z.infer<typeof EvalIdParamSchema>;

// PATCH /api/evals/:id/author

export const UpdateEvalAuthorParamsSchema = EvalIdParamSchema;

export const UpdateEvalAuthorRequestSchema = z.object({
  author: EmailSchema,
});

export const UpdateEvalAuthorResponseSchema = MessageResponseSchema;

export type UpdateEvalAuthorParams = z.infer<typeof UpdateEvalAuthorParamsSchema>;
export type UpdateEvalAuthorRequest = z.infer<typeof UpdateEvalAuthorRequestSchema>;
export type UpdateEvalAuthorResponse = z.infer<typeof UpdateEvalAuthorResponseSchema>;

// GET /api/evals/:id/metadata/keys

export const GetMetadataKeysParamsSchema = EvalIdStrictParamSchema;

export const GetMetadataKeysQuerySchema = z.object({
  comparisonEvalIds: z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v : v ? [v] : []))
    .prefault([]),
});

export const GetMetadataKeysResponseSchema = z.object({
  keys: z.array(z.string()),
});

export type GetMetadataKeysParams = z.infer<typeof GetMetadataKeysParamsSchema>;
export type GetMetadataKeysQuery = z.infer<typeof GetMetadataKeysQuerySchema>;
export type GetMetadataKeysResponse = z.infer<typeof GetMetadataKeysResponseSchema>;

// GET /api/evals/:id/metadata/values

export const GetMetadataValuesParamsSchema = EvalIdStrictParamSchema;

export const GetMetadataValuesQuerySchema = z.object({
  key: z.string().min(1),
});

export const GetMetadataValuesResponseSchema = z.object({
  values: z.array(z.string()),
});

export type GetMetadataValuesParams = z.infer<typeof GetMetadataValuesParamsSchema>;
export type GetMetadataValuesQuery = z.infer<typeof GetMetadataValuesQuerySchema>;
export type GetMetadataValuesResponse = z.infer<typeof GetMetadataValuesResponseSchema>;

// POST /api/evals/:id/copy

export const CopyEvalParamsSchema = EvalIdParamSchema;

export const CopyEvalRequestSchema = z.object({
  description: z.string().optional(),
});

export const CopyEvalResponseSchema = z.object({
  id: z.string(),
  distinctTestCount: z.number(),
});

export type CopyEvalParams = z.infer<typeof CopyEvalParamsSchema>;
export type CopyEvalRequest = z.infer<typeof CopyEvalRequestSchema>;
export type CopyEvalResponse = z.infer<typeof CopyEvalResponseSchema>;

// GET /api/evals/:id/table

// Compatibility export for existing API schema consumers.
export { EVAL_TABLE_MAX_PAGE_SIZE } from '../evalConstants';

/** Query parameters for eval table endpoint. */
export const EvalTableQuerySchema = z
  .object({
    format: z.enum(['csv', 'json']).optional(),
    limit: z.coerce.number().int().positive().prefault(50),
    offset: z.coerce.number().int().nonnegative().prefault(0),
    filterMode: EvalResultsFilterMode.prefault('all'),
    search: z.string().prefault(''),
    filter: z
      .union([z.string(), z.array(z.string())])
      .transform((v) => (Array.isArray(v) ? v : v ? [v] : []))
      .prefault([]),
    comparisonEvalIds: z
      .union([z.string(), z.array(z.string())])
      .transform((v) => (Array.isArray(v) ? v : v ? [v] : []))
      .prefault([]),
  })
  .refine((query) => query.format || query.limit <= EVAL_TABLE_MAX_PAGE_SIZE, {
    message: `limit must be less than or equal to ${EVAL_TABLE_MAX_PAGE_SIZE}`,
    path: ['limit'],
  });

export type EvalTableQuery = z.infer<typeof EvalTableQuerySchema>;

const ShallowEvaluateTableSchema = z
  .object({
    head: z
      .unknown()
      .refine((value) => value !== null && typeof value === 'object', 'Expected table head object'),
    body: z.unknown().refine(Array.isArray, 'Expected table body array'),
  })
  .passthrough();

export const EvalTableResponseSchema = z
  .object({
    table: ShallowEvaluateTableSchema,
    totalCount: z.number(),
    filteredCount: z.number(),
    filteredMetrics: z.array(z.unknown()).nullable(),
    config: z.record(z.string(), z.unknown()),
    author: z.string().nullable(),
    version: z.number(),
    id: z.string(),
    stats: z.unknown(),
  })
  .passthrough();

export const EvalTableJsonExportResponseSchema = z.lazy(() => EvaluateTableSchema);
export type EvalTableResponse = z.infer<typeof EvalTableResponseSchema>;

// POST /api/eval/job

/**
 * Schema for creating a new evaluation job.
 * Based on EvaluateTestSuiteWithEvaluateOptions type.
 * Note: prompts must be an array for this endpoint (evaluate() expects array).
 */
export const CreateJobRequestSchema = TestSuiteConfigSchema.omit({ basePath: true })
  .extend({
    // Override prompts to require array - evaluate() calls .map() on prompts
    prompts: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])),
    evaluateOptions: EvaluateOptionsSchema.optional(),
    sourceEvalId: z.string().min(1).optional(),
  })
  .passthrough();

export const CreateJobResponseSchema = z.object({
  id: z.string().uuid(),
});

export type CreateJobRequest = z.infer<typeof CreateJobRequestSchema>;
export type CreateJobResponse = z.infer<typeof CreateJobResponseSchema>;

// GET /api/eval/job/:id

export const GetJobParamsSchema = z.object({
  id: z.string().uuid(),
});

export const GetJobResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('in-progress'),
    progress: z.number(),
    total: z.number(),
    logs: z.array(z.string()),
  }),
  z.object({
    status: z.literal('complete'),
    result: z.record(z.string(), z.unknown()).nullable(),
    evalId: z.string().nullable(),
    logs: z.array(z.string()),
  }),
  z.object({
    status: z.literal('error'),
    logs: z.array(z.string()),
  }),
]);

export type GetJobParams = z.infer<typeof GetJobParamsSchema>;
export type GetJobResponse = z.infer<typeof GetJobResponseSchema>;

// PATCH /api/eval/:id

export const UpdateEvalParamsSchema = EvalIdParamSchema;

/** Schema for EvaluateTable - permissive to allow complex nested structures. */
export const EvaluateTableSchema = z
  .object({
    head: z.object({
      prompts: z.array(z.record(z.string(), z.unknown())),
      vars: z.array(z.string()),
    }),
    body: z.array(z.record(z.string(), z.unknown())),
  })
  .passthrough();

export const UpdateEvalRequestSchema = z.object({
  table: EvaluateTableSchema.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const UpdateEvalResponseSchema = MessageResponseSchema;

export type UpdateEvalParams = z.infer<typeof UpdateEvalParamsSchema>;
export type UpdateEvalRequest = z.infer<typeof UpdateEvalRequestSchema>;
export type UpdateEvalResponse = z.infer<typeof UpdateEvalResponseSchema>;

// POST /api/eval/:id/results

export const AddResultsParamsSchema = EvalIdParamSchema;

// Zod normally accumulates errors for every row. Keep the first invalid
// row in place for its indexed error path, without parsing the rest.
function uploadArray<T extends z.ZodType>(row: T) {
  return z.preprocess((value) => {
    if (Array.isArray(value)) {
      const invalid = value.findIndex((item) => !row.validate(item));
      if (invalid >= 0) {
        return value.slice(0, invalid + 1);
      }
    }
    return value;
  }, z.array(row));
}

// The reader hashes label, then id, then raw (including structured prompts).
const uploadPrompt = z
  .looseObject({
    label: z.string().nullish(),
    id: z.string().nullish(),
    raw: z.unknown().optional(),
  })
  .refine(
    (p) =>
      Boolean(p.label || p.id) ||
      typeof p.raw === 'string' ||
      (p.raw != null && typeof p.raw === 'object'),
    'Expected a label, ID or raw prompt',
  );
const uploadResult = z.looseObject({
  id: z.string().min(1).nullish(),
  promptIdx: z.number().int().nonnegative(),
  testIdx: z.number().int().nonnegative(),
  prompt: uploadPrompt,
  testCase: z.looseObject({}),
  provider: z.looseObject({}),
  success: z.boolean(),
  score: z.number(),
});
export const AddResultsRequestSchema = uploadArray(uploadResult);

export type AddResultsParams = z.infer<typeof AddResultsParamsSchema>;
export type AddResultsRequest = z.infer<typeof AddResultsRequestSchema>;

// POST /api/eval/replay

export const ReplayRequestSchema = z.object({
  evaluationId: z.string().min(1),
  testIndex: z.number().int().nonnegative().optional(),
  prompt: z.string().min(1),
  variables: z.record(z.string(), z.unknown()).optional(),
});

export const ReplayResponseSchema = z.object({
  // Server serializes non-string outputs to JSON for UI compatibility
  output: z.string(),
  // Providers can emit null, string, or undefined for errors
  error: z.string().nullable().optional(),
  // Full response object preserved for debugging (may contain structured output)
  response: z.record(z.string(), z.unknown()).optional(),
});

export type ReplayRequest = z.infer<typeof ReplayRequestSchema>;
export type ReplayResponse = z.infer<typeof ReplayResponseSchema>;

// POST /api/eval/:evalId/results/:id/rating

export const SubmitRatingParamsSchema = z.object({
  evalId: z.string().min(1),
  id: z.string().min(1),
});

/** Permissive grading result schema. */
export const SubmitRatingRequestSchema = z
  .object({
    pass: z.boolean(),
    score: z.number(),
  })
  .passthrough();

/**
 * Response is the persisted EvalResult row. The route returns the updated
 * record so external SDKs/CLIs can read refreshed metrics without a follow-up
 * fetch. The shape is permissive because EvalResult does not have a Zod
 * schema — only the most commonly-read fields are validated.
 */
export const SubmitRatingResponseSchema = z
  .object({
    id: z.string(),
    success: z.boolean(),
    score: z.number(),
  })
  .passthrough();

export type SubmitRatingParams = z.infer<typeof SubmitRatingParamsSchema>;
export type SubmitRatingRequest = z.infer<typeof SubmitRatingRequestSchema>;
export type SubmitRatingResponse = z.infer<typeof SubmitRatingResponseSchema>;

// POST /api/eval (save eval to database)

// Prompt relations need a text label and a hashable identity (see insertEvalPrompts).
const prompts = uploadArray(
  uploadPrompt.refine(
    (prompt) => typeof (prompt.label || prompt.display || prompt.raw) === 'string',
    'Expected prompt text',
  ),
);
const LegacySaveResultsSchema = z.looseObject({
  table: z.looseObject({ head: z.looseObject({ prompts }) }),
});

export const SaveEvalRequestSchema = z
  .object({
    data: z
      .object({
        results: LegacySaveResultsSchema,
        config: z.record(z.string(), z.unknown()),
      })
      .passthrough()
      .optional(),
    // Alternative v4 format fields
    config: z.record(z.string(), z.unknown()).optional(),
    prompts: prompts.optional(),
    // Older initial saves may omit grading fields.
    results: uploadArray(uploadResult.partial({ success: true, score: true })).optional(),
    author: z.string().nullable().optional(),
    // createdAt can be string (ISO date) or number (Unix timestamp)
    createdAt: z
      .union([z.string(), z.number()])
      .refine((value) => Number.isFinite(new Date(value).getTime()), 'Invalid creation date')
      .optional(),
    vars: uploadArray(z.string()).optional(),
  })
  .passthrough()
  .refine(
    (body) => body.data || (body.results && body.config),
    'Missing required fields: results and config are required for v4 format',
  );

export const SaveEvalResponseSchema = z.object({
  id: z.string(),
});

export type SaveEvalRequest = z.infer<typeof SaveEvalRequestSchema>;
export type SaveEvalResponse = z.infer<typeof SaveEvalResponseSchema>;

// DELETE /api/eval/:id

export const DeleteEvalParamsSchema = EvalIdParamSchema;
export const DeleteEvalResponseSchema = MessageResponseSchema;

export type DeleteEvalParams = z.infer<typeof DeleteEvalParamsSchema>;
export type DeleteEvalResponse = z.infer<typeof DeleteEvalResponseSchema>;

// DELETE /api/eval (bulk delete)

export const BulkDeleteEvalsRequestSchema = z.object({
  ids: z.array(z.string().min(1)).min(1),
});

export type BulkDeleteEvalsRequest = z.infer<typeof BulkDeleteEvalsRequestSchema>;

/** Grouped schemas for server-side validation. */
export const EvalSchemas = {
  CreateJob: {
    Request: CreateJobRequestSchema,
    Response: CreateJobResponseSchema,
  },
  GetJob: {
    Params: GetJobParamsSchema,
    Response: GetJobResponseSchema,
  },
  Update: {
    Params: UpdateEvalParamsSchema,
    Request: UpdateEvalRequestSchema,
    Response: UpdateEvalResponseSchema,
  },
  UpdateAuthor: {
    Params: UpdateEvalAuthorParamsSchema,
    Request: UpdateEvalAuthorRequestSchema,
    Response: UpdateEvalAuthorResponseSchema,
  },
  MetadataKeys: {
    Params: GetMetadataKeysParamsSchema,
    Query: GetMetadataKeysQuerySchema,
    Response: GetMetadataKeysResponseSchema,
  },
  MetadataValues: {
    Params: GetMetadataValuesParamsSchema,
    Query: GetMetadataValuesQuerySchema,
    Response: GetMetadataValuesResponseSchema,
  },
  Copy: {
    Params: CopyEvalParamsSchema,
    Request: CopyEvalRequestSchema,
    Response: CopyEvalResponseSchema,
  },
  Table: {
    Params: EvalIdParamSchema,
    Query: EvalTableQuerySchema,
    Response: EvalTableResponseSchema,
    JsonExportResponse: EvalTableJsonExportResponseSchema,
  },
  AddResults: {
    Params: AddResultsParamsSchema,
    Request: AddResultsRequestSchema,
  },
  Replay: {
    Request: ReplayRequestSchema,
    Response: ReplayResponseSchema,
  },
  SubmitRating: {
    Params: SubmitRatingParamsSchema,
    Request: SubmitRatingRequestSchema,
    Response: SubmitRatingResponseSchema,
  },
  Save: {
    Request: SaveEvalRequestSchema,
    Response: SaveEvalResponseSchema,
  },
  Delete: {
    Params: DeleteEvalParamsSchema,
    Response: DeleteEvalResponseSchema,
  },
  BulkDelete: {
    Request: BulkDeleteEvalsRequestSchema,
  },
} as const;

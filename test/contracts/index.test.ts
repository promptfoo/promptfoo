import { describe, expect, it } from 'vitest';
import {
  BaseTokenUsageSchema,
  buildInputPromptDescription,
  CompletionTokenDetailsSchema,
  DocumentMediaInjectionPlacementSchema,
  DocxInjectionPlacementSchema,
  ErrorResponseSchema,
  GetUserIdResponseSchema,
  GetUserResponseSchema,
  getInputDescription,
  getInputType,
  InputDefinitionObjectSchema,
  InputsSchema,
  isTransformFunction,
  LoginResponseSchema,
  NunjucksFilterMapSchema,
  normalizeInputDefinition,
  normalizeInputs,
  PromptConfigSchema,
  ProviderEnvOverridesSchema,
  StringOrFunctionSchema,
  XlsxInjectionPlacementSchema,
} from '../../src/contracts';

describe('contracts leaf surface', () => {
  describe('barrel exports', () => {
    it('accepts transform expressions and callbacks, distinguishing the callable form', () => {
      const transform = () => 'ok';
      expect(StringOrFunctionSchema.parse('output.trim()')).toBe('output.trim()');
      expect(StringOrFunctionSchema.parse(transform)).toBe(transform);
      expect(isTransformFunction(transform)).toBe(true);
      expect(isTransformFunction('output.trim()')).toBe(false);
      expect(isTransformFunction({ transform })).toBe(false);
      expect(isTransformFunction(null)).toBe(false);
    });

    it('retains endpoint-specific error codes and rejects contradictory success flags', () => {
      const error = { error: 'Nope', success: false, code: 'E_TEST' };
      expect(ErrorResponseSchema.parse({ error: 'Nope' })).toEqual({ error: 'Nope' });
      expect(ErrorResponseSchema.parse(error)).toEqual(error);
      expect(ErrorResponseSchema.safeParse({ ...error, success: true }).success).toBe(false);
    });

    it('requires a successful login and strips private identity fields', () => {
      const login = {
        success: true,
        user: { id: 'u', name: 'User', email: 'u@example.com' },
        organization: { id: 'o', name: 'Org' },
        app: { url: 'https://app.promptfoo.dev' },
      };
      const privateUser = { ...login.user, apiKey: 'private' };
      expect(LoginResponseSchema.parse({ ...login, user: privateUser })).toEqual(login);
      expect(LoginResponseSchema.safeParse({ ...login, success: false }).success).toBe(false);
    });

    it("preserves the Anthropic SDK's OpenTelemetry settings", () => {
      const env = {
        ANTHROPIC_OPEN_TELEMETRY: 'true',
        ANTHROPIC_OPEN_TELEMETRY_PROPAGATION: 'false',
        ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE: 'content',
        ANTHROPIC_OPEN_TELEMETRY_TRACES_MAX_CONTENT_BYTES: '100000',
      };

      expect(ProviderEnvOverridesSchema.parse(env)).toEqual(env);
    });

    it('accepts an installation without an email and retains its user ID', () => {
      expect(GetUserResponseSchema.parse({ email: null })).toEqual({ email: null });
      expect(GetUserIdResponseSchema.parse({ id: 'abc' })).toEqual({ id: 'abc' });
    });
  });

  describe('token usage schemas', () => {
    it('preserves completion details and separate assertion, attacker and generation totals', () => {
      const completionDetails = {
        reasoning: 4,
        acceptedPrediction: 1,
        rejectedPrediction: 0,
        cacheReadInputTokens: 5,
        cacheCreationInputTokens: 0,
      };
      const usage = {
        prompt: 10,
        completion: 5,
        total: 15,
        numRequests: 1,
        cached: 10,
        incurredTokenUsage: { total: 0, assertions: { total: 2 } },
        completionDetails,
        assertions: {
          prompt: 1,
          completion: 1,
          numRequests: 1,
          completionDetails: { reasoning: 1 },
        },
        attacker: { prompt: 8, completion: 2, total: 10, numRequests: 1 },
        generation: { prompt: 12, completion: 4, total: 16, numRequests: 2 },
      };
      expect(CompletionTokenDetailsSchema.parse(completionDetails)).toEqual(completionDetails);
      expect(BaseTokenUsageSchema.parse(usage)).toEqual(usage);
    });

    it('rejects non-number token counts', () => {
      expect(BaseTokenUsageSchema.safeParse({ prompt: '10' }).success).toBe(false);
    });
  });

  it('preserves callable template filters and rejects unresolved names', () => {
    const filters = { upper: (s: string) => s.toUpperCase() };
    expect(NunjucksFilterMapSchema.parse(filters).upper('hello')).toBe('HELLO');
    expect(NunjucksFilterMapSchema.safeParse({ upper: 'not a fn' }).success).toBe(false);
  });

  it('preserves optional prompt prefixes and suffixes', () => {
    const config = { prefix: 'before', suffix: 'after' };
    expect(PromptConfigSchema.parse(config)).toEqual(config);
    expect(PromptConfigSchema.parse({})).toEqual({});
    expect(PromptConfigSchema.safeParse({ prefix: 1 }).success).toBe(false);
  });

  it('rejects input names that cannot be used as template identifiers', () => {
    for (const name of ['1invalid', 'has-hyphen', 'has space']) {
      expect(InputsSchema.safeParse({ [name]: 'desc' }).success, name).toBe(false);
    }
  });

  it('reserves comments and footnotes for DOCX among document formats', () => {
    const shared = ['body', 'header', 'footer'];
    const docx = [...shared, 'comment', 'footnote'];
    expect(DocxInjectionPlacementSchema.array().parse(docx)).toEqual(docx);
    expect(DocumentMediaInjectionPlacementSchema.array().parse(shared)).toEqual(shared);
    for (const placement of ['comment', 'footnote']) {
      expect(DocumentMediaInjectionPlacementSchema.safeParse(placement).success).toBe(false);
    }
    const image = {
      description: 'screenshot',
      type: 'image',
      config: { injectionPlacements: ['comment'] },
    };
    expect(InputDefinitionObjectSchema.safeParse(image).success).toBe(false);
  });

  it('accepts each xlsx placement', () => {
    for (const placement of ['cell', 'formula', 'hyperlink', 'comment', 'hidden-sheet']) {
      expect(XlsxInjectionPlacementSchema.safeParse(placement).success).toBe(true);
    }
  });

  it('accepts xlsx placement and config for xlsx inputs', () => {
    expect(
      InputDefinitionObjectSchema.safeParse({
        description: 'sheet',
        type: 'xlsx',
        config: {
          injectionPlacements: ['formula'],
          xlsx: {
            cells: {
              cell: 'C6',
              formula: 'D8',
            },
            hiddenSheetName: '_review_notes',
            sheetName: 'Review',
          },
        },
      }).success,
    ).toBe(true);
  });

  it('rejects invalid xlsx placements and config', () => {
    expect(
      InputDefinitionObjectSchema.safeParse({
        description: 'sheet',
        type: 'xlsx',
        config: { injectionPlacements: ['body'] },
      }).success,
    ).toBe(false);
    expect(
      InputDefinitionObjectSchema.safeParse({
        description: 'sheet',
        type: 'xlsx',
        config: { xlsx: { cells: { cell: 'A1:B2' } } },
      }).success,
    ).toBe(false);
    expect(
      InputDefinitionObjectSchema.safeParse({
        description: 'sheet',
        type: 'xlsx',
        config: { xlsx: { sheetName: 'Invalid/Sheet' } },
      }).success,
    ).toBe(false);
    expect(
      InputDefinitionObjectSchema.safeParse({
        description: 'doc',
        type: 'docx',
        config: { xlsx: { cells: { cell: 'C6' } } },
      }).success,
    ).toBe(false);
  });

  it('preserves typed document options and normalizes legacy input descriptions', () => {
    const report = {
      description: 'uploaded report',
      type: 'pdf' as const,
      config: { benign: true, injectionPlacements: ['header'] },
    };
    const text = { description: 'user question', type: 'text' as const };
    const inputs = InputsSchema.parse({
      _report: report,
      user_question: 'user question',
      typed: text,
    });
    expect(normalizeInputs(inputs)).toEqual({ _report: report, user_question: text, typed: text });
    expect(normalizeInputs(undefined)).toBeUndefined();
    expect(normalizeInputDefinition({ description: 'user question' })).toEqual(text);
    expect(getInputDescription('user question')).toBe('user question');
    expect(getInputType(report)).toBe('pdf');
  });

  it('tells generators which file format to populate with the supplied description', () => {
    for (const [type, label] of [
      ['pdf', 'PDF document'],
      ['docx', 'DOCX document'],
      ['xlsx', 'XLSX spreadsheet'],
      ['image', 'image'],
    ] as const) {
      const prompt = buildInputPromptDescription({ description: 'uploaded report', type });
      expect(prompt).toContain('uploaded report');
      expect(prompt).toContain(label);
      expect(prompt).toMatch(/embed.*file/i);
    }
  });

  it('requests non-adversarial content only for inputs marked benign', () => {
    expect(buildInputPromptDescription('a question')).toBe('a question');
    const prompt = buildInputPromptDescription({
      description: 'a question',
      type: 'text',
      config: { benign: true },
    });
    expect(prompt).toContain('a question');
    expect(prompt).toContain('non-adversarial');
  });
});

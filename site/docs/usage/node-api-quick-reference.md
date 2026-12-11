---
sidebar_label: Node API Quick Reference
sidebar_position: 23
title: Node API quick reference
description: Quick lookup for promptfoo's Node.js API, covering common eval, provider, assertion, cache, guardrail, red team, and utility tasks.
---

# Node API Quick Reference

Quick lookup guide for the promptfoo Node module API. Find what you need fast.

## Import Statement

```typescript
import {
  // Main function
  evaluate,

  // Providers
  loadApiProvider,
  loadApiProviders,

  // Assertions
  assertions,

  // Caching
  cache,

  // Safety
  guardrails,

  // Adversarial testing
  redteam,

  // Types and utilities
  generateTable,
  isTransformFunction,
} from 'promptfoo';
```

---

## Most Used APIs

### 1. **`evaluate(testSuite, options?)`** ⭐

Run evaluation tests.

```typescript
import { evaluate } from 'promptfoo';

await evaluate({
  prompts: ['What is 2+2?'],
  providers: ['openai:gpt-5.5'],
  tests: [
    {
      vars: {},
      assert: [{ type: 'contains', value: '4' }],
    },
  ],
});
```

**Key Options:**

- `cache: false` - Bypass caching for this eval
- `maxConcurrency: number` - Parallel execution limit
- `progressCallback` - Track completed evaluations

Set `outputPath` and `writeLatestResults` on `testSuite`, the first argument.

---

### 2. **`assertions.runAssertion(params)`** ⭐

Test a single output.

```typescript
await assertions.runAssertion({
  assertion: { type: 'contains', value: 'yes' },
  test: { vars: { question: 'test' } },
  providerResponse: { output: 'yes, I agree' },
});
```

---

### 3. **`loadApiProvider(path, context?)`** ⭐

Load a provider.

```typescript
import { loadApiProvider } from 'promptfoo';

const provider = await loadApiProvider('openai:gpt-5.5', {
  env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
});
```

**Supported providers:**

- `openai:gpt-5.5` (Responses on OpenAI), `openai:responses:gpt-5.5`, `openai:chat:gpt-5.5`
- `anthropic:messages:claude-opus-5`, `anthropic:messages:claude-sonnet-5`
- `vertex:claude-opus-5`, `bedrock:*`, `azure:responses:gpt-5.4`
- `file://./custom.js`

---

## Common Tasks

### Task: Test Multiple Providers

```typescript
import { loadApiProviders } from 'promptfoo';

const providers = await loadApiProviders(['openai:gpt-5.5', 'anthropic:messages:claude-opus-5']);
try {
  for (const provider of providers) {
    const result = await provider.callApi('What is 2 + 2?');
    console.log(provider.id(), result.error ?? result.output);
  }
} finally {
  await Promise.all(providers.map((provider) => provider.cleanup?.()));
}
```

---

### Task: Custom Grading

```typescript
{
  type: 'javascript',
  value: (output, context) => ({
    pass: output.length > 50,
    score: Math.min(output.length / 100, 1),
    reason: 'Output too short'
  })
}
```

---

### Task: Save Results

```typescript
import { evaluate } from 'promptfoo';

await evaluate({
  prompts: ['What is 2 + 2?'],
  providers: ['openai:gpt-5.5'],
  tests: [{ assert: [{ type: 'contains', value: '4' }] }],
  outputPath: 'results.json',
});
```

---

### Task: Disable Cache

```typescript
import { evaluate } from 'promptfoo';

const evalRecord = await evaluate({ prompts: ['Hello'], providers: ['echo'] }, { cache: false });
```

---

### Task: Isolate Cache

```typescript
await cache.withCacheNamespace('v1', async () => {
  return evaluate(testSuite);
});
```

---

## API by Category

### Evaluation Functions

| Function                     | Purpose                  | Stability |
| ---------------------------- | ------------------------ | --------- |
| `evaluate()`                 | Run full test suite      | ✅ Stable |
| `assertions.runAssertion()`  | Test single output       | ✅ Stable |
| `assertions.runAssertions()` | Test multiple assertions | ✅ Stable |

### Provider Functions

| Function             | Purpose                 | Stability |
| -------------------- | ----------------------- | --------- |
| `loadApiProvider()`  | Load one provider       | ✅ Stable |
| `loadApiProviders()` | Load multiple providers | ✅ Stable |

### Cache Functions

| Function                     | Purpose            | Stability |
| ---------------------------- | ------------------ | --------- |
| `cache.enableCache()`        | Turn on caching    | ✅ Stable |
| `cache.disableCache()`       | Turn off caching   | ✅ Stable |
| `cache.clearCache()`         | Delete cached data | ✅ Stable |
| `cache.withCacheNamespace()` | Isolate cache      | ✅ Stable |
| `cache.fetchWithCache()`     | Cached HTTP fetch  | ✅ Stable |

### Assertion Functions

| Function                     | Purpose           | Stability |
| ---------------------------- | ----------------- | --------- |
| `assertions.runAssertion()`  | Run one assertion | ✅ Stable |
| `assertions.runAssertions()` | Run multiple      | ✅ Stable |

### Guardrails Functions

| Function                | Purpose                        | Stability |
| ----------------------- | ------------------------------ | --------- |
| `guardrails.guard()`    | Moderation check               | ✅ Stable |
| `guardrails.pii()`      | PII detection                  | ✅ Stable |
| `guardrails.harm()`     | Harm detection                 | ✅ Stable |
| `guardrails.adaptive()` | Policy-based prompt adaptation | ✅ Stable |

### Red Team Functions

| Function             | Purpose           | Stability       |
| -------------------- | ----------------- | --------------- |
| `redteam.generate()` | Generate attacks  | ⚠️ Experimental |
| `redteam.run()`      | Run red team test | ⚠️ Experimental |
| `redteam.Plugins`    | Attack plugins    | ⚠️ Experimental |
| `redteam.Strategies` | Attack strategies | ⚠️ Experimental |

### Utility Functions

| Function                | Purpose            | Stability |
| ----------------------- | ------------------ | --------- |
| `generateTable()`       | Format results     | ✅ Stable |
| `isTransformFunction()` | Check if transform | ✅ Stable |

---

## Assertion Types Quick Reference

### Basic Assertions

```typescript
// Check if output contains text
{ type: 'contains', value: 'expected text' }

// Check if output matches regex
{ type: 'regex', value: '^valid.*pattern$' }

// Check if output equals exactly
{ type: 'equals', value: 'exact match' }

// Check if output does NOT contain
{ type: 'not-contains', value: 'forbidden text' }
```

### LLM-Evaluated

```typescript
// Grade with custom rubric
{
  type: 'llm-rubric',
  value: 'Is the output helpful? 1-5.'
}

// Similarity check
{
  type: 'similarity',
  value: 'reference text',
  threshold: 0.8
}
```

### Custom Logic

```typescript
// JavaScript function
{
  type: 'javascript',
  value: (output, context) => ({
    pass: true,
    score: 0.95,
    reason: 'Custom logic passed'
  })
}
```

---

## Common Patterns

### Pattern: Generate Tests Dynamically

```typescript
const tests = dataArray.map((item) => ({
  vars: item,
  assert: [{ type: 'contains', value: item.expected }],
}));
```

### Pattern: A/B Test Models

Compare the scores of two models using [separate cache namespaces](./node-api-examples.md#example-8-namespaced-cache-for-ab-testing).

### Pattern: Tracking Progress {#pattern-streaming-results}

Use `progressCallback` for counts during the run. Call `toEvaluateSummary()` on the returned record for individual results. See the [progress example](./node-api-examples.md#example-12-streaming-results-processing).

### Pattern: Batch Testing Providers

```typescript
import { assertions, loadApiProviders } from 'promptfoo';

const providers = await loadApiProviders(['openai:gpt-5.5', 'anthropic:messages:claude-opus-5']);
const prompt = 'What is 2 + 2? Answer with a digit.';

try {
  for (const provider of providers) {
    const providerResponse = await provider.callApi(prompt);
    if (providerResponse.error) {
      throw new Error(providerResponse.error);
    }
    const result = await assertions.runAssertion({
      provider,
      prompt,
      providerResponse,
      test: {},
      assertion: { type: 'equals', value: '4' },
    });
    console.log(provider.id(), result.pass, result.reason);
  }
} finally {
  await Promise.all(providers.map((provider) => provider.cleanup?.()));
}
```

---

## Environment Variables

```bash
# Caching
PROMPTFOO_CACHE_ENABLED=true
PROMPTFOO_CACHE_PATH=~/.promptfoo/cache
PROMPTFOO_CACHE_TTL=1209600         # Seconds (default: 14 days)
PROMPTFOO_CACHE_TYPE=disk           # or 'memory'

# Logging
LOG_LEVEL=debug                     # or 'info', 'warn', 'error'

# Disable remote features
PROMPTFOO_DISABLE_REMOTE_GENERATION=true

# API Keys
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
```

---

## Error Handling

### Common Errors

**"Provider not found"**

```typescript
// Check provider is spelled correctly
'openai:gpt-5.5'; // ✓ Correct
'gpt-5.5'; // ✗ Missing provider prefix
```

**"API key required"**

```typescript
import { loadApiProvider } from 'promptfoo';

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
  throw new Error('Set OPENAI_API_KEY before loading the provider.');
}
const provider = await loadApiProvider('openai:gpt-5.5', { env: { OPENAI_API_KEY: apiKey } });
```

**"Cache error"**

```typescript
// Clear cache if corrupted
await cache.clearCache();

// Or disable temporarily
cache.disableCache();
```

---

## TypeScript Types

Key exported types:

```typescript
import type {
  EvaluateTestSuite,
  EvaluateOptions,
  EvaluateSummary,
  Assertion,
  ApiProvider,
  GradingResult,
} from 'promptfoo';
```

---

## Getting Help

- **API Reference**: Full documentation at `/docs/usage/node-api-reference`
- **Examples**: Advanced examples at `/docs/usage/node-api-examples`
- **Issues**: GitHub issues at https://github.com/promptfoo/promptfoo/issues
- **Discord**: Community at https://discord.gg/gHPS9jjfbs

---

## Performance Tips

1. **Use caching** - Dramatically speeds up repeated evals
2. **Increase concurrency** - `maxConcurrency: 20` for parallel tests
3. **Batch operations** - Test multiple items in one eval
4. **Namespace cache** - Isolate v1 vs v2 results
5. **Track progress** - Use `progressCallback`; read final results after the evaluation finishes

---

## Next Steps

- Read [API Reference](/docs/usage/node-api-reference) for complete docs
- Check [Examples](/docs/usage/node-api-examples) for real-world patterns
- Try [Configuration Guide](/docs/configuration/guide) for YAML setup

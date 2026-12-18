import { expect, it } from 'vitest';
import { TestSuiteConfigSchema, TestSuiteSchema } from '../../src/types';

const tempo = { id: 'tempo', endpoint: 'https://tempo.example.com/team-west/tempo' };
const braintrust = {
  id: 'braintrust',
  endpoint: 'https://api.braintrust.dev',
  projectId: '12345678-1234-4123-8123-123456789abc',
  auth: { token: 'sample' },
};
const auth = { username: 'public-key', password: 'secret-key' };
const langfuse = { id: 'langfuse', endpoint: 'https://cloud.langfuse.com', auth };
const suite = (provider: object, queryDelay?: number) => ({
  providers: [],
  prompts: [],
  tracing: { enabled: true, provider, queryDelay },
});

it.each([
  [tempo, 0],
  [{ ...tempo, timeout: 300_000, auth: { token: 'sample' } }, 300_000],
  [braintrust, 1000],
  [langfuse, 1000],
] as const)(
  'preserves provider settings through configuration and suite validation (%o)',
  (provider, queryDelay) => {
    const config = suite(provider, queryDelay);
    const parsed = TestSuiteConfigSchema.parse(config);
    expect(TestSuiteSchema.parse(parsed).tracing).toMatchObject({ provider, queryDelay });
  },
);

it('validates provider credentials and query delay on resolved suites', () => {
  const endpoint = 'https://user:sample@tempo.example.com';
  expect(TestSuiteSchema.safeParse(suite({ ...tempo, endpoint })).success).toBe(false);
  expect(TestSuiteSchema.safeParse(suite(tempo, -1)).success).toBe(false);
});

it.each([
  'file:///tmp/traces',
  'https://user:sample@tempo.example.com',
  ...[
    '?opaque=secret',
    '#token=secret',
    '/token-privateTenantCredential123',
    '/%74oken-privateTenantCredential123',
    '/2e163f4d-28e2-4f84-b6d2-05e13058d6aa',
    '/2e163f4d28e24f84b6d205e13058d6aa',
    '/eyJheader.payload.signature',
  ].map((path) => `https://tempo.example.com/tempo${path}`),
])('rejects the unsafe trace endpoint %s', (endpoint) => {
  expect(TestSuiteConfigSchema.safeParse(suite({ ...tempo, endpoint })).success).toBe(false);
});

it.each([
  { ...tempo, id: 'jaeger' },
  { id: 'tempo' },
  { ...tempo, timeout: 0 },
  { ...tempo, timeout: 1.5 },
  { ...tempo, timeout: 300_001 },
  { ...tempo, auth: { username: 'user' } },
  { ...tempo, auth: { token: 'sample', username: 'user', password: 'password' } },
  { ...braintrust, projectId: undefined },
  { ...braintrust, projectId: 'not-a-project-id' },
  { ...braintrust, auth: undefined },
  { ...langfuse, auth: undefined },
  { ...langfuse, auth: { username: 'public-key' } },
  { ...langfuse, auth: { password: 'secret-key' } },
  { ...langfuse, auth: { ...langfuse.auth, token: 'sample' } },
])('rejects invalid provider settings %o', (provider) => {
  expect(TestSuiteConfigSchema.safeParse(suite(provider)).success).toBe(false);
});

it.each([-1, 0.5, 300_001])('rejects invalid query delay %s', (queryDelay) => {
  expect(TestSuiteConfigSchema.safeParse(suite(tempo, queryDelay)).success).toBe(false);
});

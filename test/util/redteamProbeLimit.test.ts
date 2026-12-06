import { randomUUID } from 'crypto';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import { evalResultsTable, evalsTable } from '../../src/database/tables';
import { isLoggedIntoCloud } from '../../src/globalConfig/accounts';
import { runDbMigrations } from '../../src/migrate';
import {
  checkRedteamProbeLimit,
  getMonthlyRedteamProbeUsage,
  MONTHLY_PROBE_LIMIT,
} from '../../src/util/redteamProbeLimit';

vi.mock('../../src/globalConfig/accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/globalConfig/accounts')>()),
  isLoggedIntoCloud: vi.fn(),
}));

async function insertEval(
  requests: (number | undefined)[],
  {
    createdAt = Date.now(),
    isRedteam = true,
    config = {},
  }: Partial<typeof evalsTable.$inferInsert> = {},
) {
  const db = await getDb();
  const evalId = randomUUID();
  await db.insert(evalsTable).values({ id: evalId, createdAt, isRedteam, config, results: {} });
  await db.insert(evalResultsTable).values(
    requests.map((numRequests, testIdx) => ({
      id: randomUUID(),
      evalId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      promptIdx: 0,
      testIdx,
      testCase: {},
      prompt: { raw: 'test', label: 'test' },
      provider: { id: 'echo' },
      response: { tokenUsage: { numRequests } },
      success: true,
      score: 1,
    })),
  );
}

describe('monthly red team probe quota', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });

  beforeEach(async () => {
    const db = await getDb();
    await db.delete(evalResultsTable);
    await db.delete(evalsTable);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 2, 15, 12));
    vi.mocked(isLoggedIntoCloud).mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('includes scans created at the start of this local month, excluding older scans and ordinary evals', async () => {
    const start = new Date(2026, 2, 1).getTime();
    await insertEval([20], { createdAt: start - 1 });
    await insertEval([3], { createdAt: start });
    await insertEval([10], { isRedteam: false });
    expect(await getMonthlyRedteamProbeUsage()).toBe(3);
  });

  it('sums target requests across current and legacy scans, counting a missing request count as one', async () => {
    await insertEval([0, 2, 2, undefined]);
    await insertEval([10], { isRedteam: false, config: { redteam: { plugins: [] } } });
    expect(await getMonthlyRedteamProbeUsage()).toBe(15);
  });

  it('starts with the full quota when there are no results', async () => {
    expect(await checkRedteamProbeLimit()).toEqual({
      withinLimit: true,
      used: 0,
      limit: MONTHLY_PROBE_LIMIT,
      remaining: MONTHLY_PROBE_LIMIT,
    });
  });

  it.each([
    { used: MONTHLY_PROBE_LIMIT - 1, withinLimit: true, remaining: 1 },
    { used: MONTHLY_PROBE_LIMIT, withinLimit: false, remaining: 0 },
    { used: MONTHLY_PROBE_LIMIT + 1, withinLimit: false, remaining: 0 },
  ])('reports the available quota after $used probes', async ({ used, withinLimit, remaining }) => {
    await insertEval([used]);
    expect(await checkRedteamProbeLimit()).toEqual({
      used,
      withinLimit,
      limit: MONTHLY_PROBE_LIMIT,
      remaining,
    });
  });

  it('allows a cloud user to continue after exhausting the local quota', async () => {
    await insertEval([MONTHLY_PROBE_LIMIT]);
    vi.mocked(isLoggedIntoCloud).mockReturnValue(true);
    expect(await checkRedteamProbeLimit()).toMatchObject({
      withinLimit: true,
      limit: Infinity,
      remaining: Infinity,
    });
  });
});

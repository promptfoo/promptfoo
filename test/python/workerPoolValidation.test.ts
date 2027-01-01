import { afterEach, describe, expect, it, vi } from 'vitest';
import { validatePythonPath } from '../../src/python/pythonUtils';
import { PythonWorker } from '../../src/python/worker';
import { PythonWorkerPool } from '../../src/python/workerPool';

vi.mock('../../src/python/pythonUtils', () => ({ validatePythonPath: vi.fn() }));
vi.mock('../../src/python/worker', () => ({ PythonWorker: vi.fn() }));

afterEach(() => vi.resetAllMocks());

describe('Python worker pool count validation', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, 1.5, 2 ** 53, 'two', '2'])(
    'rejects %s before interpreter lookup or worker construction',
    async (count) => {
      // A missing guard must fail safely rather than entering an unbounded spawn loop.
      vi.mocked(validatePythonPath).mockRejectedValue(new Error('unexpected interpreter lookup'));
      const pool = new PythonWorkerPool('provider.py', 'call_api', count as number);

      const pending = pool.initialize();
      await expect(pending).rejects.toThrow('Worker count must be a positive safe integer');
      expect(validatePythonPath).not.toHaveBeenCalled();
      expect(PythonWorker).not.toHaveBeenCalled();
      expect(pool.getWorkerCount()).toBe(0);
    },
  );
});

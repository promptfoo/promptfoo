import { describe, expect, it, vi } from 'vitest';
import { withPrivateRangeGuard } from '../../src/util/fetch/guardContext';
import { getNunjucksEngine } from '../../src/util/templates';

describe('guarded diagnostic rendering', () => {
  it('looks up only own scalar data and never evaluates it a second time', async () => {
    const engine = getNunjucksEngine();
    const inherited = Object.create({ sample: 'inherited' });
    const data = { nested: { sample: '{{ other }}' }, other: 'expanded', inherited };
    await withPrivateRangeGuard(async () => {
      expect(engine.renderString('{{ nested.sample }}|{{ inherited.sample }}', data)).toBe(
        '{{ other }}|',
      );
      expect(() => engine.renderString('{% if other %}yes{% endif %}', data)).toThrow(
        'PROMPTFOO_BLOCK_PRIVATE_RANGES',
      );
      const callback = vi.fn();
      engine.renderString('{{ range(1) }}', {}, callback);
      expect(callback).toHaveBeenCalledWith(expect.any(Error), null);
    });
    expect(engine.renderString('{{ other | upper }}', data)).toBe('EXPANDED');
  });
});

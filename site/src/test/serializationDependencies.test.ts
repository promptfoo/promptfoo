import { createRequire } from 'node:module';

import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const core = createRequire(require.resolve('@docusaurus/core/package.json'));
const bundler = createRequire(core.resolve('@docusaurus/bundler'));

it.each(['copy-webpack-plugin', 'css-minimizer-webpack-plugin'])(
  '%s serializes executable options without exposing script end tags',
  (plugin) => {
    const serialize = createRequire(bundler.resolve(plugin))('serialize-javascript');
    const value = Object.assign(() => 1, {
      toString: () => 'function f() { return 1 }//</script',
    });
    expect(serialize({ value }, { space: 2 })).not.toMatch(/<\/script[\t\n\f\r />]/i);

    // Keep the misleading </script= prefix verbatim through the test transform.
    const transform = new Function(
      "return function f(x){ return x</script=+/ ? '</script><img src=x onerror=alert(1)>' : x.toUpperCase() }",
    )();
    const serialized = serialize({ transform, include: /\.css$/i });
    expect(serialized).not.toMatch(/<\/script[\t\n\f\r />]/i);
    const restored = new Function(`return (${serialized});`)();
    expect(restored.transform('styles')).toBe('STYLES');
    expect(restored.transform('!')).toBe('</script><img src=x onerror=alert(1)>');
    expect(restored.include.test('styles.CSS')).toBe(true);
    expect(restored.include.test('styles.js')).toBe(false);
  },
);

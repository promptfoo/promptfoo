import { TooltipProvider } from '@app/components/ui/tooltip';
import Prism from '@app/lib/prism';
import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CustomTargetConfiguration from './CustomTargetConfiguration';
import HttpStatusCodeTab from './tabs/HttpStatusCodeTab';

const grammars = {
  javascript: Prism.languages.javascript,
  json: Prism.languages.json,
};

afterEach(() => {
  Object.assign(Prism.languages, grammars);
});

function renderEditor(language: keyof typeof grammars, code: string) {
  return render(
    <TooltipProvider>
      {language === 'javascript' ? (
        <HttpStatusCodeTab
          selectedTarget={{ id: 'http', config: { validateStatus: code } }}
          updateCustomTarget={vi.fn()}
        />
      ) : (
        <CustomTargetConfiguration
          selectedTarget={{ id: 'openinterpreter', config: {} }}
          providerType="openinterpreter"
          rawConfigJson={code}
          setRawConfigJson={vi.fn()}
          updateCustomTarget={vi.fn()}
          bodyError={null}
        />
      )}
    </TooltipProvider>,
  );
}

for (const language of ['javascript', 'json'] as const) {
  it.each(['missing grammar', 'highlight error'])(
    `renders literal ${language} markup and trailing lines after %s`,
    (failure) => {
      if (failure === 'missing grammar') {
        delete Prism.languages[language];
      } else {
        vi.spyOn(Prism, 'highlight').mockImplementation(() => {
          throw new Error('highlight error');
        });
      }
      const code =
        'a & b < c > d\n<img src="data:,"></pre><script type="text/plain">literal</script>\n\n';
      const { container } = renderEditor(language, code);
      const pre = container.querySelector('pre')!;
      expect(pre.textContent).toBe(code);
      expect(container.querySelector('img,script')).toBeNull();
      expect(pre.lastElementChild?.tagName).toBe('BR');
      expect(container.querySelector('textarea')).toHaveValue(code);
    },
  );
}

it.each([
  ['javascript', 'const answer = 42;'],
  ['json', '{"answer":42}'],
] as const)('highlights %s when available', (language, code) => {
  const pre = renderEditor(language, code).container.querySelector('pre')!;
  expect(pre.textContent).toBe(code);
  expect(pre.querySelector('.token')).not.toBeNull();
});

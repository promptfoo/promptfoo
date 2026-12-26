import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

function Editor({ value }: { value: string }) {
  return <textarea value={value} readOnly />;
}

afterEach(() => {
  vi.doUnmock('react-simple-code-editor');
  vi.resetModules();
});

it.each([
  ['ESM', Editor],
  ['CommonJS', { default: Editor }],
  ['Vite', { default: { default: Editor } }],
] as const)('renders the %s export', async (_format, editor) => {
  vi.doMock('react-simple-code-editor', () => ({ default: editor }));
  const { default: CodeEditor } = await import('./code-editor');
  render(<CodeEditor value="draft" onValueChange={vi.fn()} highlight={(v) => v} padding={0} />);
  expect(screen.getByRole('textbox')).toHaveValue('draft');
});

import DOMPurify from 'dompurify';
import { expect, it, vi } from 'vitest';
import monacoDomPurify from './monacoDomPurify';

it('keeps diagram hooks separate from Monaco rendering and cleanup', () => {
  const diagramHook = vi.fn();
  DOMPurify.addHook('afterSanitizeAttributes', diagramHook);
  try {
    monacoDomPurify.sanitize('<b>Editor</b>');
    expect(diagramHook).not.toHaveBeenCalled();

    monacoDomPurify.removeAllHooks();
    DOMPurify.sanitize('<b>Diagram</b>');
    expect(diagramHook).toHaveBeenCalled();
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes', diagramHook);
  }
});

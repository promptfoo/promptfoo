import DOMPurify from 'dompurify';
import { expect, it, vi } from 'vitest';
import monacoDomPurify from './monacoDomPurify';

it('keeps shared sanitizer hooks separate from Monaco rendering and cleanup', () => {
  const sharedHook = vi.fn();
  DOMPurify.addHook('afterSanitizeAttributes', sharedHook);
  try {
    monacoDomPurify.sanitize('<b>Editor</b>');
    expect(sharedHook).not.toHaveBeenCalled();

    monacoDomPurify.removeAllHooks();
    DOMPurify.sanitize('<b>Shared consumer</b>');
    expect(sharedHook).toHaveBeenCalled();
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes', sharedHook);
  }
});

it('removes template expressions reconstructed after HTML reparsing', () => {
  const purify = DOMPurify(window);
  const dirty = '<p>safe prefix</p><form><div>{</form><form>{x}</form>}<p>safe suffix</p>';
  const reparsed = document.createElement('div');
  reparsed.innerHTML = purify.sanitize(dirty, { SAFE_FOR_TEMPLATES: true });

  expect(reparsed.textContent).not.toMatch(/\{\{|\}\}/);
  expect(reparsed.textContent).toContain('safe prefix');
  expect(reparsed.textContent).toContain('safe suffix');
});

it('keeps harmless animation targets but removes animated links in XHTML', () => {
  const purify = DOMPurify(window);
  const clean = purify.sanitize(
    `<svg xmlns="http://www.w3.org/2000/svg"><a>
      <animate attributeName="href" values="x;javascript:alert(1)" />
      <animate attributeName="opacity" values="0;1" />
    </a></svg>`,
    {
      PARSER_MEDIA_TYPE: 'application/xhtml+xml',
      USE_PROFILES: { svg: true },
      ADD_TAGS: ['animate'],
      ADD_ATTR: ['attributeName', 'values'],
    },
  );
  const svg = new DOMParser().parseFromString(clean, 'image/svg+xml');
  expect(svg.querySelector('animate[attributeName="href"]')).toBeNull();
  expect(svg.querySelector('animate[attributeName="opacity"]')).not.toBeNull();
});

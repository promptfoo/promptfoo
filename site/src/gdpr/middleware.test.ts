import { expect, it } from 'vitest';
import { onRequest } from '../../functions/_middleware';

async function respond(contentType: string, country?: string) {
  return onRequest({
    request: new Request('https://www.promptfoo.dev/docs/', {
      headers: country ? { 'CF-IPCountry': country } : {},
    }),
    next: async () =>
      new Response('page', {
        status: 404,
        headers: { 'content-type': contentType, 'set-cookie': 'locale=fr' },
      }),
  });
}

it('appends a secure sitewide country cookie and preserves the original response', async () => {
  const response = await respond('text/html; charset=utf-8', 'DE');
  expect(response.status).toBe(404);
  expect(await response.text()).toBe('page');
  const cookies = response.headers.getSetCookie();
  expect(cookies).toContain('locale=fr');
  const country = cookies.find((cookie) => cookie.startsWith('pf_country=DE;'));
  expect(country?.split(/;\s*/)).toEqual(
    expect.arrayContaining(['Path=/', 'Secure', 'SameSite=Lax', 'Max-Age=86400']),
  );
});

it.each([
  ['text/css', 'DE'],
  ['text/html', undefined],
])('preserves cookies on %s with country %s', async (contentType, country) => {
  const response = await respond(contentType, country);
  expect(response.headers.getSetCookie()).toEqual(['locale=fr']);
});

import { renderToString } from 'react-dom/server';

import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SITE_CONSTANTS } from '../../constants';
import GitHubStars from './index';

const buildCount = SITE_CONSTANTS.GITHUB_STARS_DISPLAY;
const day = 24 * 60 * 60 * 1000;

function seedCache(stars: string, age: number) {
  localStorage.setItem(
    'github_stars_cache_promptfoo',
    JSON.stringify({ stars, timestamp: Date.now() - age }),
  );
}

function expectCount(count: string) {
  expect(screen.getByRole('link', { name: `${count} stars on GitHub` })).toHaveTextContent(count);
}

afterEach(() => {
  localStorage.clear();
});

it('places the stars link in a list item in the mobile sidebar', () => {
  seedCache('42.3k', 0);
  render(
    <ul>
      <GitHubStars mobile />
    </ul>,
  );
  expect(screen.getByRole('list').firstElementChild).toBe(screen.getByRole('listitem'));
  expect(screen.getByRole('listitem')).toContainElement(screen.getByRole('link'));
});

it('hydrates the build count before displaying a fresh cached count without fetching', () => {
  const container = document.createElement('div');
  container.innerHTML = renderToString(<GitHubStars />);
  document.body.appendChild(container);
  expectCount(buildCount);

  vi.spyOn(Date, 'now').mockReturnValue(2 * day);
  seedCache('42.3k', day - 1);
  const onRecoverableError = vi.fn();
  render(<GitHubStars />, { container, hydrate: true, onRecoverableError });
  expect(onRecoverableError).not.toHaveBeenCalled();
  expectCount('42.3k');
  expect(fetch).not.toHaveBeenCalled();
});

it('displays the build count while replacing a day-old entry with the live count', async () => {
  seedCache('1.1k', day);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ stargazers_count: 23249 }));
  render(<GitHubStars />);
  expectCount(buildCount);
  expect(fetch).toHaveBeenCalledWith(
    'https://api.github.com/repos/promptfoo/promptfoo',
    expect.anything(),
  );
  expect(await screen.findByRole('link', { name: '23.2k stars on GitHub' })).toHaveTextContent(
    '23.2k',
  );
});

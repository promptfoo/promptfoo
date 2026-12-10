import React from 'react';

import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import BlogListPage from '../../theme/BlogListPage';
import type { Props } from '@theme/BlogListPage';

function post(title: string, featured: boolean) {
  const frontMatter = { featured };
  const metadata = {
    title,
    frontMatter,
    permalink: `/blog/${title.toLowerCase()}/`,
    tags: [{ label: 'ai-security' }],
    authors: [],
    date: '2026-01-02',
  };
  return { content: { frontMatter, metadata } };
}

it.each([
  [1, 'Latest Posts'],
  [3, 'Older Posts 3'],
] as const)('lists each post once on page %i under "%s"', (page, heading) => {
  const props = {
    metadata: { page },
    items: [post('Guide', true), post('Announcement', false)],
  } as unknown as Props;
  render(<BlogListPage {...props} />);

  expect(screen.getByRole('heading', { name: heading })).toHaveAttribute(
    'data-is-paginated',
    String(page > 1),
  );
  const guide = screen.getByRole('link', { name: /Guide/ });
  expect(guide).toHaveAttribute('href', '/blog/guide/');
  expect(within(guide).getByText('AI Security')).toBeInTheDocument();
  expect(within(guide).queryByText('Featured') !== null).toBe(page === 1);
  const announcement = screen.getByRole('link', { name: /Announcement/ });
  expect(announcement).toHaveAttribute('href', '/blog/announcement/');
  expect(within(announcement).queryByText('Featured')).not.toBeInTheDocument();
});

import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from './breadcrumb';

it('exposes one link per breadcrumb and identifies the current page', () => {
  render(
    <Breadcrumb>
      <BreadcrumbList>
        <BreadcrumbItem>
          <BreadcrumbLink asChild>
            <a href="/evals">Evals</a>
          </BreadcrumbLink>
        </BreadcrumbItem>
        <BreadcrumbSeparator />
        <BreadcrumbItem>
          <BreadcrumbPage>Latest run</BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>,
  );
  const trail = within(screen.getByRole('navigation', { name: 'breadcrumb' }));
  expect(trail.getAllByRole('listitem')).toHaveLength(2);
  expect(trail.getByRole('link', { name: 'Evals' })).toHaveAttribute('href', '/evals');
  expect(trail.getByRole('link', { current: 'page' })).toHaveAccessibleName('Latest run');
});

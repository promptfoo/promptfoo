import type { ComponentProps } from 'react';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import config from '../../../docusaurus.config';
import NavMenuCard from './index';

function renderLogin(props: Pick<ComponentProps<typeof NavMenuCard>, 'mobile' | 'onClick'> = {}) {
  const navbar = config.themeConfig?.navbar as {
    items: (ComponentProps<typeof NavMenuCard> & { type: string })[];
  };
  const login = navbar.items.find((item) => item.label === 'Log in')!;
  expect(login.type).toBe('custom-navMenuCard');
  const menu = <NavMenuCard {...login} {...props} />;
  render(props.mobile ? <ul>{menu}</ul> : menu);
  return screen.getByRole('button', { name: 'Log in' });
}

it('opens both account options without hover and closes on an outside click', async () => {
  const user = userEvent.setup();
  const trigger = renderLogin();
  await user.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('link', { name: 'OpenAI account' })).toHaveAttribute(
    'href',
    'https://promptfoo.openai.com/',
  );
  expect(screen.getByRole('link', { name: 'Promptfoo account' })).toHaveAttribute(
    'href',
    'https://promptfoo.app/',
  );
  await user.click(document.body);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('closes the mobile sidebar only after selecting an account', async () => {
  const user = userEvent.setup();
  const closeSidebar = vi.fn();
  const trigger = renderLogin({ mobile: true, onClick: closeSidebar });
  expect(screen.getByRole('list').firstElementChild).toBe(screen.getByRole('listitem'));
  expect(screen.getByRole('listitem')).toContainElement(trigger);
  await user.click(trigger);
  expect(closeSidebar).not.toHaveBeenCalled();
  await user.click(screen.getByRole('link', { name: 'OpenAI account' }));
  expect(closeSidebar).toHaveBeenCalledOnce();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('keeps a hovered menu open on the first click and dismisses it on the next', async () => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  const user = userEvent.setup();
  const trigger = renderLogin();
  await user.hover(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await user.unhover(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await user.hover(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await user.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await user.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('keeps focused account links available when the pointer leaves the menu', async () => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  const user = userEvent.setup();
  const trigger = renderLogin();
  render(<NavMenuCard label="Products" items={[{ label: 'Evals', to: '/evals/' }]} />);
  const products = screen.getByRole('button', { name: 'Products' });
  await user.click(trigger);
  await user.tab();
  expect(screen.getByRole('link', { name: 'OpenAI account' })).toHaveFocus();
  await user.hover(products);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(products).toHaveAttribute('aria-expanded', 'false');
  await user.tab();
  expect(screen.getByRole('link', { name: 'Promptfoo account' })).toHaveFocus();
  await user.tab();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(products).toHaveFocus();
});

it.each(['hover first', 'focus first'])(
  'opens only the keyboard-selected menu (%s)',
  async (order) => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
    const user = userEvent.setup();
    const login = renderLogin();
    render(<NavMenuCard label="Products" items={[{ label: 'Evals', to: '/evals/' }]} />);
    const products = screen.getByRole('button', { name: 'Products' });

    if (order === 'hover first') {
      await user.hover(products);
      expect(products).toHaveAttribute('aria-expanded', 'true');
      await user.tab();
    } else {
      await user.tab();
      await user.hover(products);
    }
    expect(login).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(login).toHaveAttribute('aria-expanded', 'true');
    expect(products).toHaveAttribute('aria-expanded', 'false');
    await user.unhover(products);
    await user.tab();
    expect(screen.getByRole('link', { name: 'OpenAI account' })).toHaveFocus();
  },
);

it('supports keyboard toggling and returns focus on Escape even with a mouse available', async () => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  const user = userEvent.setup();
  const trigger = renderLogin();
  await user.tab();
  await user.keyboard('{Enter}');
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await user.tab();
  expect(screen.getByRole('link', { name: 'OpenAI account' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await user.keyboard('{Enter}{Enter}');
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

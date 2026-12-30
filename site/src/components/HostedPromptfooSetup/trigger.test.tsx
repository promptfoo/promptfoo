import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import config from '../../../docusaurus.config';
import { ContactNavbarItem, OpenHostedSetup } from './trigger';

vi.mock('@theme/NavbarItem/DefaultNavbarItem', () => ({
  default: ({ href, label }: { href: string; label: string }) => <a href={href}>{label}</a>,
}));

const navbar = config.themeConfig?.navbar as {
  items: { type: string; href?: string; label: string }[];
};
const contact = navbar.items.find((item) => item.type === 'custom-contact')!;

it('links to OpenAI sales outside the homepage', () => {
  render(<ContactNavbarItem {...contact} />);
  expect(screen.getByRole('link', { name: 'Contact sales' })).toHaveAttribute(
    'href',
    'https://openai.com/contact-sales/',
  );
});

it('closes the mobile menu and opens hosted setup on the homepage', () => {
  const closeMenu = vi.fn();
  const showSetup = vi.fn(() => expect(screen.getByRole('button', { name: 'Menu' })).toHaveFocus());
  render(
    <OpenHostedSetup.Provider value={showSetup}>
      <button className="navbar__toggle" type="button">
        Menu
      </button>
      <ul>
        <ContactNavbarItem {...contact} mobile onClick={closeMenu} />
      </ul>
    </OpenHostedSetup.Provider>,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Get hosted access' }));
  expect(closeMenu).toHaveBeenCalledOnce();
  expect(showSetup).toHaveBeenCalledOnce();
  expect(screen.queryByRole('link')).toBeNull();
});

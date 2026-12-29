import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContactNavbarItem, OpenHostedSetup } from './trigger';

vi.mock('@theme/NavbarItem/DefaultNavbarItem', () => ({
  default: ({ to, label }: { to: string; label: string }) => <a href={to}>{label}</a>,
}));

const contact = { to: '/contact/', label: 'Book a Demo' };

it('keeps the normal contact link outside the homepage', () => {
  render(<ContactNavbarItem {...contact} />);
  expect(screen.getByRole('link', { name: contact.label })).toHaveAttribute('href', contact.to);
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

  fireEvent.click(screen.getByRole('button', { name: 'Request hosted access' }));
  expect(closeMenu).toHaveBeenCalledOnce();
  expect(showSetup).toHaveBeenCalledOnce();
  expect(screen.queryByRole('link')).toBeNull();
});

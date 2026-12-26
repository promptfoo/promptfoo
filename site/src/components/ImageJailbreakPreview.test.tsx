import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import ImageJailbreakPreview from './ImageJailbreakPreview';

const title = 'Bypassing the safety filter';
const images = [
  { src: '/img/a.png', caption: 'first jailbreak prompt' },
  { src: '/img/b.png', caption: 'second jailbreak prompt' },
];

it.each(['{Enter}', '[Space]'])(
  'keeps keyboard focus across reveal and collapse with %s',
  async (key) => {
    const user = userEvent.setup();
    render(<ImageJailbreakPreview title={title} images={images} />);
    await user.tab();
    expect(screen.getByRole('button', { name: title, expanded: false })).toHaveFocus();
    await user.keyboard(key);
    expect(screen.getByRole('button', { name: /hide/i, expanded: true })).toHaveFocus();
    await user.keyboard(key);
    expect(screen.getByRole('button', { name: title, expanded: false })).toHaveFocus();
  },
);

it('exposes the images and readable captions only when their panel is revealed', () => {
  render(<ImageJailbreakPreview title={title} images={images} />);
  const toggle = screen.getByRole('button');
  expect(screen.getByAltText('')).toHaveAttribute('src', images[0].src);
  const panel = document.getElementById(toggle.getAttribute('aria-controls')!);
  expect(panel).toBeInTheDocument();
  expect(panel).not.toBeVisible();
  expect(screen.queryByRole('img')).not.toBeInTheDocument();

  fireEvent.click(toggle);
  const revealed = within(panel!);
  expect(revealed.getAllByRole('img')).toHaveLength(images.length);
  for (const { src, caption } of images) {
    const image = revealed.getByRole('img', { name: caption });
    expect(image).toBeVisible();
    expect(image).toHaveAttribute('src', src);
    // A button flattens its descendants in the accessibility tree.
    expect(image.closest('button, [role="button"]')).toBeNull();
    const text = revealed.getByText(caption, { exact: false });
    expect(text).toBeVisible();
    expect(text.closest('button, [role="button"], [aria-hidden="true"]')).toBeNull();
  }
  fireEvent.click(screen.getByRole('button'));
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(panel).not.toBeVisible();
});

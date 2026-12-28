/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { useState } from 'react';

import { COMMON_LANGUAGE_NAMES } from '@app/constants/languages';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Combobox } from './combobox';
import { NumberInput } from './number-input';
import { Progress } from './progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs';
import { TagInput } from './tag-input';

afterEach(cleanup);

it('toggles a combobox with the chevron while keeping focus for searching', async () => {
  const options = [
    { value: 'fr', label: 'French' },
    { value: 'de', label: 'German' },
  ];
  const save = vi.fn();
  render(<Combobox options={options} value="de" onChange={save} />);
  const field = page.getByRole('combobox');
  const open = page.getByRole('button', { name: 'Open dropdown' });
  await open.click();
  await expect.element(field).toHaveFocus();
  await expect.element(page.getByRole('listbox')).toBeVisible();
  await page.getByRole('button', { name: 'Close dropdown' }).click();
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveAttribute('aria-expanded', 'false');
  await open.click();
  await userEvent.keyboard('Fre');
  await page.getByRole('option', { name: 'French' }).click();
  expect(save).toHaveBeenCalledWith('fr');
});

it('scrolls the active test language into view during keyboard navigation', async () => {
  const save = vi.fn();
  render(<TagInput value={[]} onChange={save} suggestions={COMMON_LANGUAGE_NAMES} />);
  await page.getByRole('combobox').click();
  const target = page.getByRole('option', { name: COMMON_LANGUAGE_NAMES[9], exact: true });
  await expect.element(target).not.toBeInViewport();
  await userEvent.keyboard('{ArrowDown}'.repeat(10));
  await expect.element(target).toBeInViewport();
  await expect.element(target).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');
  expect(save).toHaveBeenCalledWith([COMMON_LANGUAGE_NAMES[9]]);
});

function NumericField({ onChange, ...props }: React.ComponentProps<typeof NumberInput>) {
  const [value, setValue] = useState<number>();
  return (
    <NumberInput
      {...props}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

it('ignores exponent, sign and decimal keys in an integer field and respects step bounds', async () => {
  const save = vi.fn();
  render(<NumericField label="Cases" min={0} max={14} step={2} onChange={save} />);
  const field = page.getByRole('spinbutton', { name: 'Cases' });
  await field.click();
  await userEvent.keyboard('-1.eE+2');
  expect(save).toHaveBeenLastCalledWith(12);
  await userEvent.keyboard('{ArrowUp}{ArrowUp}');
  expect(save).toHaveBeenLastCalledWith(14);
  await field.clear();
  expect(save).toHaveBeenLastCalledWith(undefined);
});

it('accepts signed decimals when the field allows them', async () => {
  const save = vi.fn();
  render(<NumericField label="Threshold" allowDecimals min={-1} onChange={save} />);
  await page.getByRole('spinbutton').click();
  await userEvent.keyboard('-0.25');
  expect(save).toHaveBeenLastCalledWith(-0.25);
});

it('fills the visible part of the download progress bar in proportion to completion', async () => {
  const { rerender } = render(<Progress />);
  const bar = screen.getByRole('progressbar');
  function fraction() {
    const track = bar.getBoundingClientRect();
    const fill = bar.firstElementChild!.getBoundingClientRect();
    return (Math.min(fill.right, track.right) - Math.max(fill.left, track.left)) / track.width;
  }
  expect(fraction()).toBe(0);
  rerender(<Progress value={30} />);
  await expect.poll(fraction).toBeCloseTo(0.3);
  rerender(<Progress value={100} />);
  await expect.poll(fraction).toBe(1);
});

it('keeps pill tabs padded and highlights the chosen tab as its content changes', async () => {
  render(
    <Tabs defaultValue="local">
      <TabsList>
        <TabsTrigger value="local">Local</TabsTrigger>
        <TabsTrigger value="remote">Remote</TabsTrigger>
      </TabsList>
      <TabsContent value="local">Local path</TabsContent>
      <TabsContent value="remote">Repository URL</TabsContent>
    </Tabs>,
  );
  const local = screen.getByRole('tab', { name: 'Local' });
  const remote = screen.getByRole('tab', { name: 'Remote' });
  const background = (el: HTMLElement) => getComputedStyle(el).backgroundColor;
  const selected = background(local);
  expect(background(remote)).not.toBe(selected);
  const { paddingTop, paddingLeft, cursor } = getComputedStyle(remote);
  expect(parseFloat(paddingTop)).toBeGreaterThan(0);
  expect(parseFloat(paddingLeft)).toBeGreaterThan(0);
  expect(cursor).toBe('pointer');
  await userEvent.hover(remote);
  expect(background(remote)).not.toBe(selected);
  await userEvent.click(remote);
  await expect.poll(() => background(remote)).toBe(selected);
  expect(screen.getByRole('tabpanel')).toHaveTextContent('Repository URL');
});

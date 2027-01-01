import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { useResultsViewSettingsStore as settings, useTableStore } from '../store';
import TableSettingsModal from './TableSettingsModal';

const onClose = vi.fn();
const zoom = vi.fn();
const get = settings.getState;

beforeEach(() => {
  useTableStore.setState({ viewerTableDefaults: undefined });
  onClose.mockReset();
  zoom.mockReset();
  settings.setState(settings.getInitialState(), true);
});

const modal = (open = true) => (
  <TableSettingsModal
    open={open}
    onClose={onClose}
    resultsTableZoom={1.25}
    onResultsTableZoomChange={zoom}
  />
);
const checkbox = (name: string) => screen.getByRole('checkbox', { name });
const button = (name: string) => screen.getByRole('button', { name });
const lengthSlider = () => screen.getByRole('slider', { name: 'Max text length' });

it('applies viewer table defaults on first visit and reset, respecting personal choices', async () => {
  const viewerTableDefaults = { prettifyJson: true, showPassFail: false };
  useTableStore.setState({ viewerTableDefaults });
  renderWithProviders(modal());
  const json = checkbox('Prettify JSON');
  const indicators = checkbox('Pass/fail indicators');
  expect(json).toBeChecked();
  expect(indicators).not.toBeChecked();
  await userEvent.click(json);
  await userEvent.click(indicators);
  expect(get()).toMatchObject({ prettifyJson: false, showPassFail: true });
  await userEvent.click(button('Reset settings to defaults'));
  expect(get()).toMatchObject(viewerTableDefaults);
});

it('restores every display default while preserving comparison and column preferences', async () => {
  const preferences = {
    comparisonEvalIds: ['compare'],
    hiddenVarNamesBySchema: { schema: ['owner'] },
  };
  settings.setState({
    ...preferences,
    stickyHeader: false,
    wordBreak: 'break-all',
    renderMarkdown: false,
    prettifyJson: false,
    showPrompts: true,
    showPassFail: false,
    showPassReasons: true,
    showMetricPills: false,
    showInferenceDetails: false,
    maxTextLength: 200,
    maxImageWidth: 220,
    maxImageHeight: 240,
  });
  renderWithProviders(modal());
  const setter = vi.fn(get().setMaxTextLength);
  act(() => settings.setState({ setMaxTextLength: setter }));
  const defaults = {
    ...preferences,
    stickyHeader: true,
    wordBreak: 'break-word',
    renderMarkdown: true,
    prettifyJson: true,
    showPrompts: false,
    showPassFail: true,
    showPassReasons: false,
    showMetricPills: true,
    showInferenceDetails: true,
    maxTextLength: 500,
    maxImageWidth: 500,
    maxImageHeight: 300,
  };
  let stateAtZoom: ReturnType<typeof get> | undefined;
  zoom.mockImplementation(() => {
    stateAtZoom = get();
  });
  await userEvent.click(button('Reset settings to defaults'));
  expect(setter).toHaveBeenCalledExactlyOnceWith(500);
  expect(zoom).toHaveBeenCalledExactlyOnceWith(1);
  expect(stateAtZoom).toMatchObject(defaults);
  expect(get()).toMatchObject(defaults);
});

it.each([
  ['Sticky header', 'stickyHeader', false],
  ['Full prompts', 'showPrompts', true],
  ['Inference details', 'showInferenceDetails', false],
  ['Render Markdown', 'renderMarkdown', true],
  ['Prettify JSON', 'prettifyJson', true],
  ['Force line breaks', 'wordBreak', 'break-all'],
] as const)('applies %s to its setting', async (label, key, expected) => {
  renderWithProviders(modal());
  const toggle = checkbox(label);
  await userEvent.click(toggle);
  expect(get()[key]).toBe(expected);
  expect(toggle).toHaveAttribute('aria-checked', String(Boolean(expected)));
});

it('disables pass reasons and metric pills while indicators are hidden', async () => {
  renderWithProviders(modal());
  const indicators = checkbox('Pass/fail indicators');
  const reasons = checkbox('Pass reasons');
  const pills = checkbox('Metrics pills');
  await userEvent.click(indicators);
  expect(get().showPassFail).toBe(false);
  expect(reasons).toBeDisabled();
  expect(pills).toBeDisabled();
  await userEvent.click(screen.getByText('Pass reasons'));
  expect(get().showPassReasons).toBe(false);

  await userEvent.click(indicators);
  await userEvent.click(reasons);
  expect(get().showPassReasons).toBe(true);
  await userEvent.click(pills);
  expect(get().showMetricPills).toBe(false);
});

it('commits unlimited length at the slider endpoint and shows it on reopening', async () => {
  settings.setState({ maxTextLength: 750 });
  const { rerender } = renderWithProviders(modal());
  expect(lengthSlider()).toHaveAttribute('aria-valuenow', '750');
  lengthSlider().focus();
  await userEvent.keyboard('{End}');
  expect(get().maxTextLength).toBe(Infinity);
  rerender(modal(false));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  rerender(modal());
  expect(screen.getByText('Unlimited')).toBeVisible();
  lengthSlider().focus();
  await userEvent.keyboard('{ArrowLeft}');
  expect(get().maxTextLength).toBe(1000);
});

it('forwards the chosen zoom factor', async () => {
  renderWithProviders(modal());
  const select = screen.getByRole('combobox', { name: 'Results zoom' });
  expect(select).toHaveTextContent('125%');
  await userEvent.click(select);
  await userEvent.click(screen.getByRole('option', { name: '150%' }));
  expect(zoom).toHaveBeenCalledWith(1.5);
});

it.each(['Done', 'Close'])('dismisses with %s', async (name) => {
  renderWithProviders(modal());
  await userEvent.click(button(name));
  expect(onClose).toHaveBeenCalledOnce();
});

import { renderWithProviders as render } from '@app/utils/testutils';
import { createEvent, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GALLERY_SORT } from './gallerySorting';
import ResultsGallery from './ResultsGallery';
import { useResultsViewSettingsStore } from './store';
import type { EvaluateTable, EvaluateTableOutput } from '@promptfoo/types';

const providers = [
  {
    id: 'openai:codex-sdk',
    label: 'Codex A',
    config: { model: 'model-a', model_reasoning_effort: 'xhigh' },
  },
  { id: 'anthropic:claude-agent-sdk', label: 'Claude B', config: { model: 'model-b' } },
];
function dragBefore(target: HTMLElement, dataTransfer: object) {
  const event = createEvent.dragOver(target, { dataTransfer });
  // jsdom's DragEvent fallback does not retain pointer coordinates.
  Object.defineProperties(event, { clientX: { value: -1 }, clientY: { value: -1 } });
  fireEvent(target, event);
}
function fixture(): EvaluateTable {
  const base: EvaluateTableOutput = {
    id: 'html',
    cost: 0,
    failureReason: 0,
    latencyMs: 1000,
    namedScores: { motion: 1 },
    pass: true,
    prompt: 'Draw an animation',
    score: 1,
    testCase: {},
    text: 'Done',
    response: {
      output: 'Done',
      metadata: { htmlPreview: { html: '<svg></svg>', title: 'Pelican' } },
    },
  };
  return {
    head: {
      vars: ['case'],
      prompts: providers.map((provider) => ({
        provider: provider.label,
        raw: '',
        display: '',
        label: '',
        id: provider.id,
      })),
    },
    body: [
      {
        testIdx: 0,
        test: { description: 'Cycling' },
        vars: ['pelican'],
        outputs: [
          base,
          {
            ...base,
            id: 'video',
            response: { output: 'Done' },
            video: {
              url: 'data:video/webm;base64,fixture',
              format: 'webm',
              thumbnail: 'data:image/png;base64,fixture',
            },
          },
        ],
      },
    ],
  };
}
beforeEach(() => {
  useResultsViewSettingsStore.setState({
    galleryColumns: 'auto',
    galleryFields: ['providerLabel', 'model', 'agent', 'var:case'],
    showGalleryFieldNames: true,
    resultsViewMode: 'gallery',
    gallerySortByEval: {},
    galleryValueOrders: {},
    galleryDefaultSort: null,
    galleryHiddenByEval: {},
  });
});
afterEach(() => vi.resetAllMocks());
describe('results gallery', () => {
  it('applies the chosen number of columns and returns to the automatic layout', async () => {
    const user = userEvent.setup();
    render(<ResultsGallery table={fixture()} renderDetails={() => null} />);
    const grid = screen.getAllByTestId('gallery-card')[0].parentElement?.parentElement;
    expect(grid).toHaveClass('xl:grid-cols-3');

    await user.click(screen.getByRole('button', { name: 'Cards per row · Auto' }));
    await user.click(screen.getByRole('menuitemradio', { name: '6' }));
    expect(grid).toHaveClass('sm:grid-cols-6');
    expect(grid).not.toHaveClass('xl:grid-cols-3');
    expect(useResultsViewSettingsStore.getState().galleryColumns).toBe('6');

    await user.click(screen.getByRole('button', { name: 'Cards per row · 6' }));
    expect(screen.getByRole('menuitemradio', { name: '6', checked: true })).toBeVisible();
    await user.click(screen.getByRole('menuitemradio', { name: 'Auto' }));
    expect(grid).toHaveClass('xl:grid-cols-3');
  });

  it('starts still, plays HTML and video together, and unmounts players when stopped', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ResultsGallery
        table={fixture()}
        providers={providers}
        renderDetails={() => 'Rating controls'}
      />,
    );
    expect(screen.getAllByTestId('gallery-card')).toHaveLength(2);
    expect(container.querySelectorAll('iframe, video')).toHaveLength(0);
    expect(within(screen.getAllByTestId('gallery-card')[0]).getByText('model-a')).toBeVisible();
    expect(within(screen.getAllByTestId('gallery-card')[1]).getByText('model-b')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Play all on page' }));
    expect(screen.getByTestId('gallery-live-html')).toHaveAttribute('sandbox', 'allow-scripts');
    expect(screen.getByTestId('gallery-video')).toHaveAttribute('autoplay');
    await user.click(screen.getByRole('button', { name: 'Stop all' }));
    expect(container.querySelectorAll('iframe, video')).toHaveLength(0);
  });
  it('opens only the clicked result, retains rating access and closes back to still cards', async () => {
    const user = userEvent.setup();
    render(
      <ResultsGallery
        table={fixture()}
        providers={providers}
        renderDetails={(entry) => `Rate ${entry.output.id}`}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Open Pelican' }));
    expect(screen.getByTestId('gallery-expanded-html')).toBeVisible();
    expect(screen.queryByTestId('gallery-video')).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Details & rating' }));
    expect(screen.getByText('Rate html')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByTestId('gallery-expanded-html')).not.toBeInTheDocument();
  });
  it('lets users select and persist caption fields independently of table columns', async () => {
    const user = userEvent.setup();
    render(<ResultsGallery table={fixture()} providers={providers} renderDetails={() => null} />);
    await user.click(screen.getByRole('button', { name: /Card fields/ }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('checkbox', { name: 'Reasoning effort' }));
    await user.keyboard('{Escape}');
    expect(screen.getByText('xhigh')).toBeVisible();
    expect(useResultsViewSettingsStore.getState().galleryFields).toContain('reasoningEffort');
  });

  it('hides field names and lays out the selected values in two compact columns', async () => {
    const user = userEvent.setup();
    const galleryFields = ['model', 'reasoningEffort'];
    useResultsViewSettingsStore.setState({ galleryColumns: '6', galleryFields });
    render(<ResultsGallery table={fixture()} providers={providers} renderDetails={() => null} />);
    const card = screen.getAllByTestId('gallery-card')[0];
    const fieldName = within(card).getByText('Model name');
    const modelValue = within(card).getByText('model-a');
    expect(fieldName).not.toHaveClass('sr-only');

    await user.click(screen.getByRole('button', { name: /Card fields/ }));
    const dialog = screen.getByRole('dialog');
    const checkbox = within(dialog).getByRole('checkbox', { name: 'Show field names' });
    expect(checkbox).toBeChecked();
    await user.click(checkbox);
    await user.keyboard('{Escape}');

    expect(fieldName).toHaveClass('sr-only');
    expect(modelValue.closest('dl')).toHaveClass('grid', 'grid-cols-2');
    expect(modelValue).toHaveAttribute('title', 'model-a');
    expect(within(card).getByText('xhigh')).toBeVisible();
    expect(useResultsViewSettingsStore.getState().galleryFields).toEqual(galleryFields);
    expect(useResultsViewSettingsStore.getState().showGalleryFieldNames).toBe(false);
  });

  it('sorts by fields and accepts a dragged custom field-value order', async () => {
    const user = userEvent.setup();
    render(
      <ResultsGallery
        evalId="sorting"
        table={fixture()}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Sort results' }));
    await user.click(screen.getByRole('combobox', { name: 'Sort order' }));
    await user.click(screen.getByRole('option', { name: 'Descending' }));
    expect(
      screen.getAllByTestId('gallery-card').map((card) => card.getAttribute('data-result-id')),
    ).toEqual(['video', 'html']);
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(screen.getByRole('button', { name: 'Move value model-a' }), {
      dataTransfer,
    });
    dragBefore(screen.getByText('model-b', { selector: 'ol span' }).closest('li')!, dataTransfer);
    fireEvent.drop(screen.getByText('model-b', { selector: 'ol span' }).closest('li')!, {
      dataTransfer,
    });
    expect(useResultsViewSettingsStore.getState().gallerySortByEval.sorting.mode).toBe('custom');
    expect(
      screen.getAllByTestId('gallery-card').map((card) => card.getAttribute('data-result-id')),
    ).toEqual(['html', 'video']);
  });

  it('shares edited value orders with other evals and puts unfamiliar values last', () => {
    const store = useResultsViewSettingsStore.getState();
    store.setGallerySort('other', {
      ...DEFAULT_GALLERY_SORT,
      mode: 'custom',
      valueOrders: { model: ['model-a', 'model-b'] },
    });
    store.setGallerySort('edited', {
      ...DEFAULT_GALLERY_SORT,
      mode: 'custom',
      valueOrders: { model: ['model-b', 'model-a'] },
      secondary: [{ field: 'reasoningEffort', mode: 'custom' }],
    });
    const table = fixture();
    table.body[0].outputs.push({
      ...table.body[0].outputs[0],
      id: 'new',
      metadata: { modelName: 'A new model' },
    });
    const { unmount } = render(
      <ResultsGallery
        evalId="other"
        table={table}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    expect(
      screen.getAllByTestId('gallery-card').map((card) => card.getAttribute('data-result-id')),
    ).toEqual(['video', 'html', 'new']);
    unmount();
    render(
      <ResultsGallery
        evalId="brand-new"
        table={table}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    expect(
      screen.getAllByTestId('gallery-card').map((card) => card.getAttribute('data-result-id')),
    ).toEqual(['video', 'html', 'new']);
  });

  it('switches from field sorting to card ordering when dragging and saves it per eval', () => {
    useResultsViewSettingsStore
      .getState()
      .setGallerySort('first', { ...DEFAULT_GALLERY_SORT, mode: 'desc' });
    const { unmount } = render(
      <ResultsGallery
        evalId="first"
        table={fixture()}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    const cards = screen.getAllByTestId('gallery-card');
    const dataTransfer = {
      setData: vi.fn(),
      setDragImage: vi.fn(),
      effectAllowed: '',
      dropEffect: '',
    };
    fireEvent.dragStart(within(cards[1]).getByRole('button', { name: /^Move result/ }), {
      dataTransfer,
    });
    dragBefore(cards[0], dataTransfer);
    fireEvent.drop(cards[0], { dataTransfer });
    expect(
      screen.getAllByTestId('gallery-card').map((card) => card.getAttribute('data-result-id')),
    ).toEqual(['html', 'video']);
    expect(useResultsViewSettingsStore.getState().gallerySortByEval.first.mode).toBe('manual');
    unmount();
    render(
      <ResultsGallery
        evalId="second"
        table={fixture()}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    expect(useResultsViewSettingsStore.getState().gallerySortByEval.second).toBeUndefined();
  });

  it('retains manual order after remounting and keeps result identity when opening a moved card', async () => {
    const user = userEvent.setup();
    const props = {
      evalId: 'manual',
      table: fixture(),
      providers,
      renderDetails: (entry: { output: EvaluateTableOutput }) => `Rate ${entry.output.id}`,
    };
    const { unmount } = render(<ResultsGallery {...props} />);
    const first = screen.getAllByTestId('gallery-card')[0];
    fireEvent.keyDown(within(first).getByRole('button', { name: /^Move result/ }), {
      key: 'ArrowRight',
    });
    expect(screen.getAllByTestId('gallery-card')[0]).toHaveAttribute('data-result-id', 'video');
    unmount();
    render(<ResultsGallery {...props} />);
    const moved = screen.getAllByTestId('gallery-card')[0];
    expect(moved).toHaveAttribute('data-result-id', 'video');
    await user.click(within(moved).getByRole('button', { name: /^Expand/ }));
    await user.click(screen.getByRole('tab', { name: 'Details & rating' }));
    expect(screen.getByText('Rate video')).toBeVisible();
  });

  it('adds multiple sort levels and stores each custom value order independently', async () => {
    const user = userEvent.setup();
    render(
      <ResultsGallery
        evalId="levels"
        table={fixture()}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Sort results' }));
    await user.click(screen.getByRole('button', { name: 'Add sort level' }));
    await user.click(screen.getByRole('combobox', { name: 'Sort field 2' }));
    await user.click(screen.getByRole('option', { name: 'Reasoning effort' }));
    await user.click(screen.getByRole('combobox', { name: 'Sort order 2' }));
    await user.click(screen.getByRole('option', { name: 'Manual value order' }));
    await user.click(screen.getByRole('button', { name: 'Add sort level' }));
    expect(screen.getByRole('group', { name: 'Sort level 3' })).toBeInTheDocument();
    const primary = screen.getByRole('group', { name: 'Sort level 1' });
    await user.click(within(primary).getByRole('button', { name: 'Move value model-a' }));
    await user.keyboard('{ArrowDown}');
    const saved = useResultsViewSettingsStore.getState().gallerySortByEval.levels;
    expect(saved.valueOrders.model).toEqual(['model-b', 'model-a']);
    expect(saved.secondary?.[0]).toEqual({ field: 'reasoningEffort', mode: 'custom' });
    await user.click(screen.getByRole('button', { name: 'Remove sort level 1' }));
    expect(useResultsViewSettingsStore.getState().gallerySortByEval.levels.field).toBe(
      'reasoningEffort',
    );
  });

  it('hides a result through its handle menu, persists the choice and restores it', async () => {
    const user = userEvent.setup();
    const props = { evalId: 'hide', table: fixture(), providers, renderDetails: () => null };
    const { unmount } = render(<ResultsGallery {...props} />);
    await user.click(
      within(screen.getAllByTestId('gallery-card')[0]).getByRole('button', {
        name: /^Move result/,
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Hide result' }));
    expect(screen.getAllByTestId('gallery-card')).toHaveLength(1);
    expect(useResultsViewSettingsStore.getState().galleryHiddenByEval.hide).toHaveLength(1);
    unmount();
    render(<ResultsGallery {...props} />);
    expect(screen.getAllByTestId('gallery-card')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Hidden results (1)' }));
    await user.click(screen.getByRole('menuitem', { name: 'Restore all hidden results' }));
    expect(screen.getAllByTestId('gallery-card')).toHaveLength(2);
  });

  it('inserts, moves and removes placeholders through the same gallery layout as results', async () => {
    const user = userEvent.setup();
    const props = {
      evalId: 'placeholders',
      pagination: { pageIndex: 0, pageSize: 10 },
      table: fixture(),
      providers,
      renderDetails: () => null,
    };
    const orderedCards = () =>
      within(screen.getByRole('region', { name: 'Results gallery' })).getAllByRole('article');
    const order = () => orderedCards().map((card) => card.dataset.resultId ?? 'placeholder');
    const handle = (card: HTMLElement) => within(card).getByRole('button', { name: /^Move/ });
    const addPlaceholder = async (card: HTMLElement) => {
      await user.click(handle(card));
      await user.click(screen.getByRole('menuitem', { name: 'Add placeholder to the right' }));
    };

    const { unmount } = render(<ResultsGallery {...props} />);
    await addPlaceholder(orderedCards()[0]);
    const firstPlaceholder = screen.getByTestId('gallery-placeholder');
    expect(order()).toEqual(['html', 'placeholder', 'video']);
    await addPlaceholder(firstPlaceholder);
    const secondPlaceholder = orderedCards()[2];
    expect(secondPlaceholder).toHaveAttribute('data-testid', 'gallery-placeholder');
    expect(secondPlaceholder).not.toBe(firstPlaceholder);
    expect(order()).toEqual(['html', 'placeholder', 'placeholder', 'video']);

    const dataTransfer = { setData: vi.fn(), setDragImage: vi.fn() };
    fireEvent.dragStart(handle(secondPlaceholder), { dataTransfer });
    dragBefore(orderedCards()[0], dataTransfer);
    fireEvent.drop(orderedCards()[0], { dataTransfer });
    expect(orderedCards()[0]).toBe(secondPlaceholder);
    expect(order()).toEqual(['placeholder', 'html', 'placeholder', 'video']);

    const videoHandle = handle(orderedCards()[3]);
    fireEvent.keyDown(videoHandle, { key: 'ArrowLeft' });
    expect(order()).toEqual(['placeholder', 'html', 'video', 'placeholder']);
    expect(screen.getByText(/2 results on this page/)).toBeVisible();

    unmount();
    const otherPage = render(
      <ResultsGallery {...props} pagination={{ pageIndex: 1, pageSize: 10 }} />,
    );
    expect(screen.queryByTestId('gallery-placeholder')).not.toBeInTheDocument();
    otherPage.unmount();
    render(<ResultsGallery {...props} />);
    expect(order()).toEqual(['placeholder', 'html', 'video', 'placeholder']);

    await user.click(handle(orderedCards()[0]));
    await user.click(screen.getByRole('menuitem', { name: 'Remove placeholder' }));
    expect(order()).toEqual(['html', 'video', 'placeholder']);
  });

  it('resumes field sorting when a secondary rule is edited after manually moving cards', async () => {
    useResultsViewSettingsStore.getState().setGallerySort('resume', {
      ...DEFAULT_GALLERY_SORT,
      mode: 'manual',
      secondary: [{ field: 'score', mode: 'asc' }],
    });
    const user = userEvent.setup();
    render(
      <ResultsGallery
        evalId="resume"
        table={fixture()}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Sort results' }));
    await user.click(screen.getByRole('combobox', { name: 'Sort order 2' }));
    await user.click(screen.getByRole('option', { name: 'Descending' }));
    expect(useResultsViewSettingsStore.getState().gallerySortByEval.resume.mode).toBe('asc');
    expect(
      useResultsViewSettingsStore.getState().gallerySortByEval.resume.secondary?.[0].mode,
    ).toBe('desc');
  });

  it('shows an insertion line for card and field-value drops and clears it on cancellation', async () => {
    const user = userEvent.setup();
    render(
      <ResultsGallery
        evalId="lines"
        table={fixture()}
        providers={providers}
        renderDetails={() => null}
      />,
    );
    const cards = screen.getAllByTestId('gallery-card');
    const dataTransfer = {
      setData: vi.fn(),
      setDragImage: vi.fn(),
      effectAllowed: '',
      dropEffect: '',
    };
    const handle = within(cards[0]).getByRole('button', { name: /^Move result/ });
    fireEvent.dragStart(handle, { dataTransfer });
    fireEvent.dragOver(cards[1], { dataTransfer });
    expect(screen.getByTestId('gallery-insertion-line')).toBeInTheDocument();
    expect(cards[1]).not.toHaveClass('ring-2');
    fireEvent.dragEnd(handle, { dataTransfer });
    expect(screen.queryByTestId('gallery-insertion-line')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sort results' }));
    const valueHandle = screen.getByRole('button', { name: 'Move value model-a' });
    fireEvent.dragStart(valueHandle, { dataTransfer });
    fireEvent.dragOver(screen.getByText('model-b', { selector: 'ol span' }).closest('li')!, {
      dataTransfer,
    });
    expect(screen.getByTestId('sort-value-insertion-line')).toBeInTheDocument();
    fireEvent.dragEnd(valueHandle, { dataTransfer });
    expect(screen.queryByTestId('sort-value-insertion-line')).not.toBeInTheDocument();
  });
});

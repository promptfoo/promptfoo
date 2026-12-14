import React, { useMemo, useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Checkbox } from '@app/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@app/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@app/components/ui/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@app/components/ui/tabs';
import { HIDDEN_METADATA_KEYS } from '@app/constants';
import { cn } from '@app/lib/utils';
import { resolveImageSource, resolveVideoSource } from '@app/utils/media';
import { getTokenUsageTotal } from '@app/utils/tokenUsage';
import { evaluationMetadataLabel } from '@promptfoo/util/evaluationIdentity';
import { ChevronDown, Eye, Maximize2, Play, RotateCcw, Square } from 'lucide-react';
import { ColumnSelector } from './ColumnSelector';
import { getEvaluationIdentity, IDENTITY_FIELDS, record } from './evaluationIdentity';
import GalleryCardHandle from './GalleryCardHandle';
import GalleryHtmlFrame from './GalleryHtmlFrame';
import GallerySortControls from './GallerySortControls';
import GalleryThumbnail from './GalleryThumbnail';
import {
  DEFAULT_GALLERY_SORT,
  insertGalleryItem,
  mergeGalleryOrder,
  moveGalleryItem,
  sortGalleryEntries,
} from './gallerySorting';
import { readHtmlPreview } from './HtmlOutputPreview';
import { useResultsViewSettingsStore, useTableStore } from './store';
import type { EvaluateTable, EvaluateTableOutput, EvaluateTableRow } from '@promptfoo/types';

import type { GallerySortValue } from './gallerySorting';
import type { ProviderDef } from './providerConfig';

const GALLERY_COLUMN_OPTIONS = [
  { value: 'auto', gridClass: 'sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4' },
  { value: '1', gridClass: '' },
  { value: '2', gridClass: 'sm:grid-cols-2' },
  { value: '3', gridClass: 'sm:grid-cols-3' },
  { value: '4', gridClass: 'sm:grid-cols-4' },
  { value: '5', gridClass: 'sm:grid-cols-5' },
  { value: '6', gridClass: 'sm:grid-cols-6' },
] as const;

interface GalleryEntry {
  key: string;
  row: EvaluateTableRow;
  output: EvaluateTableOutput;
  rowIndex: number;
  promptIndex: number;
  fields: Record<string, string>;
  sortValues: Record<string, GallerySortValue>;
}

function display(value: unknown): string {
  if (value == null || value === '') {
    return '—';
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function getMedia(output: EvaluateTableOutput) {
  const html =
    readHtmlPreview(output.response?.metadata?.htmlPreview) ||
    readHtmlPreview(output.metadata?.htmlPreview);
  const video = resolveVideoSource(output.video || output.response?.video);
  const text = typeof output.text === 'string' ? output.text.trim() : '';
  const svg = text.match(/(?:^|```svg\s*)(<svg[\s\S]*?<\/svg>)/i)?.[1];
  const markdownImage = text.match(/!\[[^\]]*\]\(([^\s)]+)\)/)?.[1];
  const image =
    resolveImageSource(output.images?.[0]) ||
    resolveImageSource(output.response?.images?.[0]) ||
    (svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : undefined) ||
    (markdownImage && /^(https?:|data:image\/|\/api\/)/.test(markdownImage)
      ? markdownImage
      : undefined);
  const preview = {
    ...record(output.metadata?.artifactPreview),
    ...record(output.response?.metadata?.artifactPreview),
  };
  const thumbnail = typeof preview.thumbnail === 'string' ? preview.thumbnail : undefined;
  return { html, video, image, thumbnail: resolveImageSource(thumbnail) || video?.poster || image };
}

function GalleryCardFields({
  fields,
  values,
  showNames,
}: {
  fields: { value: string; label: string }[];
  values: Record<string, string>;
  showNames: boolean;
}) {
  if (fields.length === 0) {
    return null;
  }
  return (
    <dl
      className={cn(
        'border-t border-border',
        showNames ? 'flex flex-wrap gap-x-6 gap-y-2 p-4' : 'grid grid-cols-2 gap-x-2 gap-y-1 p-2',
      )}
    >
      {fields.map((field) => {
        const value = values[field.value] || '—';
        return (
          <div
            key={field.value}
            className={cn(
              'min-w-0',
              showNames
                ? [
                    'flex grow flex-wrap items-baseline gap-x-2',
                    value.length > 40 || value.includes('\n') ? 'basis-full' : 'basis-40',
                  ]
                : 'last:odd:col-span-2',
            )}
          >
            <dt className={showNames ? 'shrink-0 text-xs text-muted-foreground' : 'sr-only'}>
              {field.label}
            </dt>
            <dd
              className={showNames ? 'line-clamp-3 break-words text-sm' : 'truncate text-xs'}
              title={value}
            >
              {value}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function LiveArtifact({
  output,
  expanded = false,
}: {
  output: EvaluateTableOutput;
  expanded?: boolean;
}) {
  const media = getMedia(output);
  if (media.html) {
    return (
      <GalleryHtmlFrame
        html={media.html.html}
        title={media.html.title}
        size={(output.video || output.response?.video)?.size}
        expanded={expanded}
      />
    );
  }
  if (media.video) {
    return <Recording output={output} />;
  }
  if (media.image) {
    return (
      <img src={media.image} alt="Generated output" className="h-full w-full object-contain" />
    );
  }
  return (
    <pre className="h-full overflow-auto whitespace-pre-wrap break-words p-4 text-sm">
      {output.text}
    </pre>
  );
}

function Recording({ output }: { output: EvaluateTableOutput }) {
  const video = getMedia(output).video;
  return video ? (
    <video
      src={video.src}
      poster={video.poster}
      autoPlay
      muted
      loop
      playsInline
      controls
      className="h-full w-full object-contain"
      data-testid="gallery-video"
    />
  ) : null;
}

export default function ResultsGallery({
  table,
  providers,
  renderDetails,
  evalId,
  pagination,
}: {
  table: EvaluateTable;
  providers?: ProviderDef[];
  renderDetails: (entry: GalleryEntry) => React.ReactNode;
  evalId?: string;
  pagination?: { pageIndex: number; pageSize: number };
}) {
  const {
    galleryColumns,
    setGalleryColumns,
    galleryFields,
    setGalleryFields,
    showGalleryFieldNames,
    setShowGalleryFieldNames,
    gallerySortByEval,
    galleryValueOrders,
    galleryDefaultSort,
    setGallerySort,
    galleryHiddenByEval,
    setGalleryHiddenResults,
  } = useResultsViewSettingsStore();
  const columnLayout =
    GALLERY_COLUMN_OPTIONS.find(({ value }) => value === galleryColumns) ??
    GALLERY_COLUMN_OPTIONS[0];
  const currentEvalId = useTableStore((state) => state.evalId);
  const metadataKeys = useTableStore((state) => state.metadataKeys);
  const scope = evalId || currentEvalId || 'preview';
  const placeholderPrefix = pagination
    ? `placeholder:${pagination.pageIndex}:${pagination.pageSize}:`
    : 'placeholder:preview:';
  const savedSort = gallerySortByEval[scope] ?? galleryDefaultSort ?? DEFAULT_GALLERY_SORT;
  const settings = useMemo(
    () => ({ ...savedSort, valueOrders: { ...savedSort.valueOrders, ...galleryValueOrders } }),
    [savedSort, galleryValueOrders],
  );
  const hiddenKeys = galleryHiddenByEval[scope] ?? [];
  // Playback deliberately isn't persisted: every visit starts with still covers.
  const [playing, setPlaying] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [draggedKey, setDraggedKey] = useState<string>();
  const [dropTarget, setDropTarget] = useState<{
    key: string;
    side: 'before' | 'after';
    axis: 'x' | 'y';
  }>();
  const [announcement, setAnnouncement] = useState('');
  const entries = useMemo(
    () =>
      table.body.flatMap((row, rowIndex) =>
        row.outputs.flatMap((output, promptIndex) => {
          if (!output) {
            return [];
          }
          const identity = getEvaluationIdentity(
            output,
            table.head.prompts[promptIndex]?.provider || '',
            providers,
            promptIndex,
          );
          const fields: Record<string, string> = {
            ...identity,
            description: display(row.description || row.test.description),
            status: output.error ? 'Error' : output.pass ? 'Pass' : 'Fail',
            score: display(output.score),
            prompt: display(output.prompt),
            latency: `${(output.latencyMs / 1000).toFixed(2)} s`,
            tokens: display(getTokenUsageTotal(output.tokenUsage)),
            cost: typeof output.cost === 'number' ? `$${output.cost.toFixed(4)}` : '—',
          };
          const sortValues: Record<string, GallerySortValue> = {
            ...identity,
            description: row.description || row.test.description,
            status: fields.status,
            score: output.score,
            prompt: output.prompt,
            latency: output.latencyMs,
            tokens: getTokenUsageTotal(output.tokenUsage),
            cost: output.cost,
          };
          table.head.vars.forEach((name, index) => {
            fields[`var:${name}`] = display(row.vars[index]);
            const value = row.vars[index];
            sortValues[`var:${name}`] =
              value == null ? undefined : typeof value === 'number' ? value : display(value);
          });
          Object.entries(output.namedScores || {}).forEach(([name, score]) => {
            fields[`metric:${name}`] = display(score);
            sortValues[`metric:${name}`] = score;
          });
          Object.entries(output.metadata || {}).forEach(([key, value]) => {
            if (!HIDDEN_METADATA_KEYS.includes(key)) {
              fields[`metadata:${key}`] = display(value);
              sortValues[`metadata:${key}`] =
                value == null ? undefined : typeof value === 'number' ? value : display(value);
            }
          });
          return [
            {
              key: `${row.testIdx}:${promptIndex}:${output.id}`,
              row,
              output,
              rowIndex,
              promptIndex,
              fields,
              sortValues,
            },
          ];
        }),
      ),
    [table, providers],
  );
  const selected = entries.find((entry) => entry.key === selectedKey);
  const sortedEntries = useMemo(
    () =>
      sortGalleryEntries(
        entries.filter((entry) => !hiddenKeys.includes(entry.key)),
        settings,
      ),
    [entries, settings, hiddenKeys],
  );
  const cards = useMemo(() => {
    const visibleResultKeys = new Set(sortedEntries.map(({ key }) => key));
    const layout: { key: string; entry?: GalleryEntry }[] = [];
    // Keep placeholder slots from the saved layout and fill the rest in the active sort order.
    let resultIndex = 0;
    for (const key of settings.cardOrder) {
      if (key.startsWith(placeholderPrefix)) {
        layout.push({ key });
      } else if (visibleResultKeys.has(key)) {
        const entry = sortedEntries[resultIndex++];
        layout.push({ key: entry.key, entry });
      }
    }
    return layout.concat(
      sortedEntries.slice(resultIndex).map((entry) => ({ key: entry.key, entry })),
    );
  }, [sortedEntries, settings.cardOrder, placeholderPrefix]);
  const fieldOptions = [
    ...IDENTITY_FIELDS.map(({ key, label }) => ({ value: key, label, group: 'Run info' })),
    ...[
      ['description', 'Description'],
      ['status', 'Status'],
      ['score', 'Score'],
      ['prompt', 'Prompt'],
      ['latency', 'Latency'],
      ['tokens', 'Tokens'],
      ['cost', 'Cost'],
    ].map(([value, label]) => ({ value, label, group: 'Result' })),
    ...table.head.vars.map((name) => ({ value: `var:${name}`, label: name, group: 'Variables' })),
    ...Array.from(
      new Set(entries.flatMap((entry) => Object.keys(entry.output.namedScores || {}))),
    ).map((name) => ({ value: `metric:${name}`, label: name, group: 'Metrics' })),
    ...Array.from(
      new Set([
        ...metadataKeys,
        ...entries.flatMap((entry) => Object.keys(entry.output.metadata || {})),
      ]),
    )
      .filter(
        (key) =>
          !HIDDEN_METADATA_KEYS.includes(key) &&
          !IDENTITY_FIELDS.some(
            (field) =>
              field.key === key ||
              (field.key === 'agent' && key === 'agentHarness') ||
              (field.key === 'model' && key === 'modelName'),
          ),
      )
      .sort()
      .map((key) => ({
        value: `metadata:${key}`,
        label: evaluationMetadataLabel(key),
        group: 'Metadata',
      })),
  ];
  const visibleFields = fieldOptions.filter(({ value }) => galleryFields.includes(value));
  const saveManualOrder = (order: string[]) =>
    setGallerySort(scope, {
      ...settings,
      mode: 'manual',
      cardOrder: mergeGalleryOrder(settings.cardOrder, order),
    });
  const addPlaceholder = (afterIndex: number) => {
    const order = cards.map(({ key }) => key);
    order.splice(afterIndex + 1, 0, `${placeholderPrefix}${crypto.randomUUID()}`);
    saveManualOrder(order);
    setAnnouncement('Placeholder added');
  };
  const moveCard = (from: string, to: string, side?: 'before' | 'after') => {
    const visible = cards.map(({ key }) => key);
    const order = side
      ? insertGalleryItem(visible, from, to, side)
      : moveGalleryItem(visible, from, to);
    saveManualOrder(order);
    setAnnouncement(`Moved card to position ${order.indexOf(from) + 1} of ${order.length}`);
  };

  return (
    <section className="flex-1 py-4" aria-label="Results gallery">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {sortedEntries.length} results on this page · {playing ? 'Playing' : 'Static previews'}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                Cards per row · {columnLayout.value === 'auto' ? 'Auto' : columnLayout.value}
                <ChevronDown className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={columnLayout.value} aria-label="Cards per row">
                {GALLERY_COLUMN_OPTIONS.map(({ value }) => (
                  <DropdownMenuRadioItem
                    key={value}
                    value={value}
                    onSelect={() => setGalleryColumns(value)}
                  >
                    {value === 'auto' ? 'Auto' : value}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <GallerySortControls
            fields={fieldOptions}
            values={Object.fromEntries(
              fieldOptions.map((field) => [
                field.value,
                Array.from(
                  new Set(
                    entries
                      .map((entry) => entry.sortValues[field.value])
                      .filter((value) => value !== undefined && value !== null && value !== '')
                      .map(String),
                  ),
                ),
              ]),
            )}
            settings={settings}
            onChange={(value) => setGallerySort(scope, value)}
          />
          {hiddenKeys.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">
                  <Eye className="size-4" />
                  Hidden results ({hiddenKeys.length})
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="max-h-72 max-w-[min(360px,calc(100vw_-_1rem))] overflow-y-auto"
              >
                <DropdownMenuItem onSelect={() => setGalleryHiddenResults(scope, [])}>
                  Restore all hidden results
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Restore a result</DropdownMenuLabel>
                {entries
                  .filter((entry) => hiddenKeys.includes(entry.key))
                  .map((entry) => (
                    <DropdownMenuItem
                      key={entry.key}
                      onSelect={() =>
                        setGalleryHiddenResults(
                          scope,
                          hiddenKeys.filter((key) => key !== entry.key),
                        )
                      }
                      className="max-w-full"
                    >
                      <span className="truncate">
                        {entry.fields.providerLabel || entry.output.id}
                      </span>
                    </DropdownMenuItem>
                  ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <ColumnSelector
            columnData={fieldOptions}
            selectedColumns={visibleFields.map((field) => field.value)}
            onChange={setGalleryFields}
            buttonLabel="Card fields"
            dialogTitle="Select card fields"
            displayOptions={
              <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={showGalleryFieldNames}
                  onCheckedChange={(checked) => setShowGalleryFieldNames(checked === true)}
                />
                Show field names
              </label>
            }
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPlaying(!playing)}
            disabled={!sortedEntries.length}
          >
            {playing ? <Square className="mr-2 size-4" /> : <Play className="mr-2 size-4" />}
            {playing ? 'Stop all' : 'Play all on page'}
          </Button>
        </div>
      </div>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      <div className={cn('grid grid-cols-1 gap-5', columnLayout.gridClass)}>
        {cards.map(({ key, entry }, index) => {
          const media = entry ? getMedia(entry.output) : undefined;
          const title = entry
            ? media?.html?.title || entry.fields.providerLabel || 'Result'
            : 'Placeholder';
          return (
            <div
              key={key}
              className="relative min-w-0"
              onDragOver={(event) => {
                if (draggedKey && draggedKey !== key) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  const box = event.currentTarget.getBoundingClientRect();
                  const columns = getComputedStyle(
                    event.currentTarget.parentElement!,
                  ).gridTemplateColumns.split(' ').length;
                  const axis = columns > 1 ? 'x' : 'y';
                  const before =
                    axis === 'x'
                      ? event.clientX <= box.left + box.width / 2
                      : event.clientY <= box.top + box.height / 2;
                  setDropTarget({ key, side: before ? 'before' : 'after', axis });
                } else if (draggedKey === key) {
                  setDropTarget(undefined);
                }
              }}
              onDrop={(event) => {
                if (draggedKey && dropTarget?.key === key) {
                  event.preventDefault();
                  moveCard(draggedKey, key, dropTarget.side);
                  setDraggedKey(undefined);
                  setDropTarget(undefined);
                }
              }}
            >
              {dropTarget?.key === key && (
                <span
                  data-testid="gallery-insertion-line"
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute z-10 rounded-full bg-primary',
                    dropTarget.axis === 'x' ? 'top-0 bottom-0 w-0.5' : 'left-0 right-0 h-0.5',
                    dropTarget.axis === 'x'
                      ? dropTarget.side === 'before'
                        ? '-left-2.5'
                        : '-right-2.5'
                      : dropTarget.side === 'before'
                        ? '-top-2.5'
                        : '-bottom-2.5',
                  )}
                />
              )}
              <article
                className={cn(
                  'group/card h-full min-w-0 overflow-hidden rounded-lg border border-border',
                  entry ? 'bg-card' : 'border-dashed bg-muted/20',
                  draggedKey === key && 'opacity-40',
                )}
                data-testid={entry ? 'gallery-card' : 'gallery-placeholder'}
                data-result-id={entry?.output.id}
                aria-label={entry ? undefined : title}
              >
                <div
                  className={cn('relative aspect-[16/10] overflow-hidden', entry && 'bg-muted/30')}
                >
                  {entry &&
                    (playing ? (
                      <LiveArtifact output={entry.output} />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSelectedKey(key)}
                        className="h-full w-full cursor-zoom-in focus-visible:outline-2 focus-visible:outline-primary"
                        aria-label={`Open ${title}`}
                      >
                        <GalleryThumbnail
                          src={media?.thumbnail}
                          video={media?.video?.src}
                          title={title}
                        />
                      </button>
                    ))}
                  {draggedKey && <div className="absolute inset-0" aria-hidden="true" />}
                  <GalleryCardHandle
                    title={title}
                    isPlaceholder={!entry}
                    onAddPlaceholder={() => addPlaceholder(index)}
                    onRemove={() => {
                      if (entry) {
                        setGalleryHiddenResults(scope, [...hiddenKeys, key]);
                        setAnnouncement('Result hidden');
                      } else {
                        setGallerySort(scope, {
                          ...settings,
                          cardOrder: settings.cardOrder.filter((cardKey) => cardKey !== key),
                        });
                        setAnnouncement('Placeholder removed');
                      }
                    }}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', key);
                      const card = event.currentTarget.closest('article');
                      if (card) {
                        event.dataTransfer.setDragImage(card, 24, 24);
                      }
                      setDraggedKey(key);
                    }}
                    onDragEnd={() => {
                      setDraggedKey(undefined);
                      setDropTarget(undefined);
                    }}
                    onKeyDown={(event) => {
                      if (['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(event.key)) {
                        event.preventDefault();
                        const target =
                          cards[
                            index + (event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1)
                          ];
                        if (target) {
                          moveCard(key, target.key);
                        }
                      }
                    }}
                  />
                  {entry && (
                    <Button
                      size="icon"
                      variant="secondary"
                      className="absolute right-2 top-2 size-8 shadow-sm opacity-0 pointer-events-none group-hover/card:opacity-100 group-hover/card:pointer-events-auto group-focus-within/card:opacity-100 group-focus-within/card:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto"
                      aria-label={`Expand ${title}`}
                      onClick={() => setSelectedKey(key)}
                    >
                      <Maximize2 className="size-4" />
                    </Button>
                  )}
                </div>
                {entry && (
                  <GalleryCardFields
                    fields={visibleFields}
                    values={entry.fields}
                    showNames={showGalleryFieldNames}
                  />
                )}
              </article>
            </div>
          );
        })}
      </div>
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedKey(undefined);
          }
        }}
      >
        <DialogContent className="flex h-[92vh] max-h-[92vh] w-[95vw] max-w-[95vw] flex-col gap-3 p-4">
          <DialogHeader className="pr-8">
            <DialogTitle>{selected?.fields.providerLabel || 'Result'}</DialogTitle>
          </DialogHeader>
          {selected && (
            <Tabs
              defaultValue="preview"
              className="flex min-h-0 flex-1 flex-col"
              key={selected.key}
            >
              <div className="flex items-center justify-between gap-2">
                <TabsList aria-label="Gallery artifact view">
                  <TabsTrigger value="preview">Preview</TabsTrigger>
                  {getMedia(selected.output).html && getMedia(selected.output).video && (
                    <TabsTrigger value="recording">Recording</TabsTrigger>
                  )}
                  <TabsTrigger value="details">Details & rating</TabsTrigger>
                </TabsList>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setRevision((value) => value + 1)}
                >
                  <RotateCcw className="mr-2 size-4" />
                  Restart
                </Button>
              </div>
              <TabsContent value="preview" className="min-h-0 flex-1 overflow-hidden">
                <LiveArtifact key={revision} output={selected.output} expanded />
              </TabsContent>
              <TabsContent value="recording" className="min-h-0 flex-1 overflow-hidden">
                <Recording key={revision} output={selected.output} />
              </TabsContent>
              <TabsContent value="details" className="min-h-0 flex-1 overflow-auto">
                {renderDetails(selected)}
              </TabsContent>
            </Tabs>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

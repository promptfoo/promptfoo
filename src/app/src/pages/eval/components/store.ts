import { HIDDEN_METADATA_KEYS } from '@app/constants';
import { callApi } from '@app/utils/api';
import { getRiskCategorySeverityMap } from '@promptfoo/presentation/redteamConfig';
import { Severity } from '@promptfoo/redteam/constants';
import {
  isPolicyMetric,
  isValidPolicyObject,
  makeDefaultPolicyName,
  makeInlinePolicyId,
} from '@promptfoo/redteam/plugins/policy/utils';
import { z } from 'zod';
import { create } from 'zustand';
import { persist, subscribeWithSelector } from 'zustand/middleware';
import logger from '../../../../../logger';
import { hasHumanRating } from './utils';
import type { Policy, PolicyObject } from '@promptfoo/redteam/types';
import type {
  EvalResultsFilterMode,
  EvalTableDTO,
  EvaluateStats,
  EvaluateTable,
  PromptMetrics,
  RedteamPluginObject,
  UnifiedConfig,
} from '@promptfoo/types';
import type { VisibilityState } from '@tanstack/react-table';

function computeHighlightCount(table: EvaluateTable | null): number {
  if (!table) {
    return 0;
  }
  return table.body.reduce((count, row) => {
    return (
      count +
      row.outputs.filter((o) => o?.gradingResult?.comment?.trim().startsWith('!highlight')).length
    );
  }, 0);
}

/**
 * Counts the number of outputs that have been manually rated by users.
 * A result is considered user-rated if it has a componentResult with assertion.type === 'human'.
 */
function computeUserRatedCount(table: EvaluateTable | null): number {
  if (!table) {
    return 0;
  }
  return table.body.reduce((count, row) => {
    return count + row.outputs.filter(hasHumanRating).length;
  }, 0);
}

function computeAvailableMetrics(table: EvaluateTable | null): string[] {
  if (!table || !table.head?.prompts) {
    return [];
  }

  const metrics = new Set<string>();
  table.head.prompts.forEach((prompt) => {
    if (prompt.metrics?.namedScores) {
      Object.keys(prompt.metrics.namedScores).forEach((metric) => {
        // Exclude policy metrics as they are handled by the separate policy filter
        if (!isPolicyMetric(metric)) {
          metrics.add(metric);
        }
      });
    }
  });

  return Array.from(metrics).sort();
}

type PolicyIdToNameMap = Record<PolicyObject['id'], PolicyObject['name']>;

/**
 * Creates a mapping of policy IDs to their names for display purposes.
 * Used by the filter form to show policy names in the dropdown.
 */
async function extractPolicyIdToNameMap(
  plugins: RedteamPluginObject[],
): Promise<PolicyIdToNameMap> {
  const map: PolicyIdToNameMap = {};
  const policyPlugins = plugins.filter(
    (plugin) => typeof plugin !== 'string' && plugin.id === 'policy',
  );

  for (let index = 0; index < policyPlugins.length; index++) {
    const plugin = policyPlugins[index];
    const policy = plugin?.config?.policy as Policy;
    if (isValidPolicyObject(policy)) {
      map[policy.id] = policy.name;
    }
    // Backwards compatibility w/ text-only inline policies.
    else if (policy) {
      const id = await makeInlinePolicyId(policy);
      map[id] = makeDefaultPolicyName(index);
    }
  }

  return map;
}

function extractUniqueStrategyIds(strategies?: Array<string | { id: string }> | null): string[] {
  const strategyIds =
    strategies?.map((strategy) => (typeof strategy === 'string' ? strategy : strategy.id)) ?? [];

  // Filter out 'retry' - it's in the config but not user-facing in the UI
  return Array.from(new Set([...strategyIds, 'basic'])).filter((id) => id !== 'retry');
}

function buildRedteamFilterOptions(
  redteam: UnifiedConfig['redteam'],
  policyNames: PolicyIdToNameMap,
) {
  if (!redteam) {
    return {};
  }
  const plugins = redteam.plugins ?? [];
  return {
    plugin: Array.from(
      new Set(plugins.map((plugin) => (typeof plugin === 'string' ? plugin : plugin.id))),
    ),
    strategy: extractUniqueStrategyIds(redteam.strategies),
    severity: computeAvailableSeverities(redteam.plugins),
    policy: Object.keys(policyNames).sort(),
  };
}

function computeAvailableSeverities(
  plugins?: Array<string | { id: string; severity?: string }> | null,
): string[] {
  if (!plugins || plugins.length === 0) {
    return [];
  }

  // Get the risk category severity map with any overrides from plugins
  const severityMap = getRiskCategorySeverityMap(
    plugins.map((plugin) =>
      typeof plugin === 'string' ? { id: plugin } : plugin,
    ) as RedteamPluginObject[],
  );

  // Extract unique severities from the map
  const severities = new Set<string>();
  Object.values(severityMap).forEach((severity) => {
    if (severity) {
      severities.add(severity);
    }
  });

  // Return sorted array of severity values (in order of criticality)
  const severityOrder = [
    Severity.Critical,
    Severity.High,
    Severity.Medium,
    Severity.Low,
    Severity.Informational,
  ];
  return severityOrder.filter((sev) => severities.has(sev));
}

interface FetchEvalOptions {
  pageIndex?: number;
  pageSize?: number;
  filterMode?: EvalResultsFilterMode;
  searchText?: string;
  skipLoadingState?: boolean;
  filters?: ResultsFilter[];
}

type EvalTableQuery = {
  evalId: string;
  options: Required<
    Pick<FetchEvalOptions, 'pageIndex' | 'pageSize' | 'filterMode' | 'searchText' | 'filters'>
  >;
};

interface ColumnState {
  selectedColumns: string[];
  columnVisibility: VisibilityState;
}

const filterOperators = {
  metric: ['is_defined', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  metadata: ['equals', 'contains', 'not_contains', 'exists'],
  plugin: ['equals', 'not_equals'],
  strategy: ['equals'],
  severity: ['equals'],
  policy: ['equals'],
} as const;

const filterSchema = z
  .object({
    type: z.enum(Object.keys(filterOperators) as (keyof typeof filterOperators)[]),
    operator: z.enum(Object.values(filterOperators).flat()),
    value: z.union([z.string(), z.number()]).default(''),
    logicOperator: z.enum(['and', 'or']).optional(),
    field: z.string().optional(),
  })
  .refine((filter) => filter.type === 'metadata' || typeof filter.value === 'string');

type FilterInput = z.infer<typeof filterSchema>;
export type ResultsFilterType = FilterInput['type'];
export type ResultsFilterOperator = FilterInput['operator'];
export type ResultsFilter = FilterInput & {
  logicOperator: 'and' | 'or';
  id: string;
  sortIndex: number;
};

export function operatorsFor(type: ResultsFilterType): readonly ResultsFilterOperator[] {
  return filterOperators[type];
}

export function parseFiltersParam(param: string | null): FilterInput[] | null {
  if (!param) {
    return [];
  }
  try {
    const filters = filterSchema
      .array()
      .parse(JSON.parse(param))
      .map((filter) => {
        // Older metric links used the value as the metric name.
        if (filter.type === 'metric' && filter.operator === 'equals' && !filter.field) {
          return {
            ...filter,
            operator: 'is_defined' as const,
            field: String(filter.value),
            value: '',
          };
        }
        return filter;
      });
    return filters.every((filter) => operatorsFor(filter.type).includes(filter.operator))
      ? filters
      : null;
  } catch {
    return null;
  }
}

type MetadataValues =
  | { status: 'loading'; controller: AbortController }
  | { status: 'ready'; values: string[] }
  | { status: 'error' };

interface TableState {
  evalId: string | null;
  setEvalId: (evalId: string | null) => void;

  author: string | null;
  setAuthor: (author: string | null) => void;

  table: EvaluateTable | null;
  setTable: (table: EvaluateTable | null) => void;

  config: Partial<UnifiedConfig> | null;
  setConfig: (config: Partial<UnifiedConfig> | null) => void;

  version: number | null;

  filteredResultsCount: number;

  highlightedResultsCount: number;
  userRatedResultsCount: number;

  totalResultsCount: number;

  /**
   * Filtered metrics calculated on the backend for the currently filtered dataset.
   * null when no filters are active or when the feature is disabled.
   * When present, components should use these metrics instead of prompt.metrics.
   */
  filteredMetrics: PromptMetrics[] | null;

  /**
   * Evaluation-level statistics including durationMs (wall-clock time).
   * Set automatically by fetchEvalData from API response.
   */
  stats: EvaluateStats | null;

  fetchEvalData: (id: string, options?: FetchEvalOptions) => Promise<EvalTableDTO | null>;
  activeEvalQuery: EvalTableQuery | null;
  tableError: string | null;
  isFetching: boolean;
  isStreaming: boolean;
  setIsStreaming: (isStreaming: boolean) => void;

  shouldHighlightSearchText: boolean;

  addFilter: (filter: FilterInput) => void;

  removeFilter: (id: ResultsFilter['id']) => void;
  resetFilters: () => void;
  updateFilter: (filter: ResultsFilter) => void;
  updateAllFilterLogicOperators: (logicOperator: ResultsFilter['logicOperator']) => void;

  filters: {
    /** Rows in display order, including incomplete filters. */
    values: ResultsFilter[];
    appliedCount: number;
    options: {
      metric: string[];
      metadata: string[];
      // Redteam-specific filter options are only available for redteam evaluations.
      plugin?: string[];
      strategy?: string[];
      severity?: string[];
      policy?: string[];
    };
    /**
     * Mapping of policy IDs to their names for display purposes.
     */
    policyIdToNameMap?: Record<string, string | undefined>;
  };

  /**
   * Metadata keys for dropdown population
   */
  metadataKeys: string[];
  metadataKeysError: boolean;
  fetchMetadataKeys: (id: string) => Promise<string[]>;
  currentMetadataKeysRequest: AbortController | null;

  metadataValues: Map<string, MetadataValues>;
  fetchMetadataValues: (id: string, key: string) => Promise<void>;
}

interface SettingsState {
  maxTextLength: number;
  setMaxTextLength: (maxTextLength: number) => void;
  wordBreak: 'break-word' | 'break-all';
  setWordBreak: (wordBreak: 'break-word' | 'break-all') => void;
  showInferenceDetails: boolean;
  setShowInferenceDetails: (showInferenceDetails: boolean) => void;
  renderMarkdown: boolean;
  setRenderMarkdown: (renderMarkdown: boolean) => void;
  prettifyJson: boolean;
  setPrettifyJson: (prettifyJson: boolean) => void;
  showPrompts: boolean;
  setShowPrompts: (showPrompts: boolean) => void;
  showPassFail: boolean;
  setShowPassFail: (showPassFail: boolean) => void;
  showPassReasons: boolean;
  setShowPassReasons: (showPassReasons: boolean) => void;
  showMetricPills: boolean;
  setShowMetricPills: (showMetricPills: boolean) => void;

  inComparisonMode: boolean;
  setInComparisonMode: (inComparisonMode: boolean) => void;
  comparisonEvalIds: string[];
  setComparisonEvalIds: (comparisonEvalIds: string[]) => void;
  stickyHeader: boolean;
  setStickyHeader: (stickyHeader: boolean) => void;

  columnStates: Record<string, ColumnState>;
  setColumnState: (evalId: string, state: ColumnState) => void;

  /**
   * Maps a schema hash (sorted var names joined) to the list of hidden var names for that schema.
   * This allows different "shapes" of evals to have different column visibility preferences.
   * Evals with the same set of variables share visibility state.
   */
  hiddenVarNamesBySchema: Record<string, string[]>;
  setHiddenVarNamesForSchema: (schemaHash: string, hiddenVarNames: string[]) => void;

  maxImageWidth: number;
  setMaxImageWidth: (maxImageWidth: number) => void;
  maxImageHeight: number;
  setMaxImageHeight: (maxImageHeight: number) => void;

  showCharts: boolean | null;
  toggleShowCharts: (defaultShowCharts: boolean) => void;
}

export const useResultsViewSettingsStore = create<SettingsState>()(
  persist(
    (set, _get) => ({
      maxTextLength: 250,
      setMaxTextLength: (maxTextLength: number) => set(() => ({ maxTextLength })),
      wordBreak: 'break-word',
      setWordBreak: (wordBreak: 'break-word' | 'break-all') => set(() => ({ wordBreak })),
      showInferenceDetails: true,
      setShowInferenceDetails: (showInferenceDetails: boolean) =>
        set(() => ({ showInferenceDetails })),
      renderMarkdown: false,
      setRenderMarkdown: (renderMarkdown: boolean) => set(() => ({ renderMarkdown })),
      prettifyJson: false,
      setPrettifyJson: (prettifyJson: boolean) => set(() => ({ prettifyJson })),
      showPrompts: false,
      setShowPrompts: (showPrompts: boolean) => set(() => ({ showPrompts })),
      showPassFail: true,
      setShowPassFail: (showPassFail: boolean) => set(() => ({ showPassFail })),
      showPassReasons: false,
      setShowPassReasons: (showPassReasons: boolean) => set(() => ({ showPassReasons })),
      showMetricPills: true,
      setShowMetricPills: (showMetricPills: boolean) => set(() => ({ showMetricPills })),

      inComparisonMode: false,
      setInComparisonMode: (inComparisonMode: boolean) => set(() => ({ inComparisonMode })),
      comparisonEvalIds: [],
      setComparisonEvalIds: (comparisonEvalIds: string[]) => set(() => ({ comparisonEvalIds })),
      stickyHeader: true,
      setStickyHeader: (stickyHeader: boolean) => set(() => ({ stickyHeader })),

      columnStates: {},
      setColumnState: (evalId: string, state: ColumnState) =>
        set((prevState) => ({
          columnStates: {
            ...prevState.columnStates,
            [evalId]: state,
          },
        })),

      hiddenVarNamesBySchema: {},
      setHiddenVarNamesForSchema: (schemaHash: string, hiddenVarNames: string[]) =>
        set((prevState) => ({
          hiddenVarNamesBySchema: {
            ...prevState.hiddenVarNamesBySchema,
            [schemaHash]: hiddenVarNames,
          },
        })),

      maxImageWidth: 500,
      setMaxImageWidth: (maxImageWidth: number) => set(() => ({ maxImageWidth })),
      maxImageHeight: 300,
      setMaxImageHeight: (maxImageHeight: number) => set(() => ({ maxImageHeight })),

      showCharts: null,
      toggleShowCharts: (defaultShowCharts: boolean) =>
        set((state) => ({ showCharts: !(state.showCharts ?? defaultShowCharts) })),
    }),
    {
      name: 'eval-settings',
      version: 2,
      migrate: (persistedState, version) => {
        const state = persistedState as Record<string, unknown>;
        if (version < 2) {
          // Remove old global hiddenVarNames, initialize new schema-based storage
          delete state.hiddenVarNames;
          state.hiddenVarNamesBySchema = {};
        }
        return state as typeof persistedState;
      },
    },
  ),
);

export function isFilterApplied(filter: Partial<ResultsFilter>): boolean {
  if (
    (filter.type === 'metadata' && filter.operator === 'exists') ||
    (filter.type === 'metric' && filter.operator === 'is_defined')
  ) {
    return Boolean(filter.field);
  }
  if (filter.type === 'metadata' || filter.type === 'metric') {
    return Boolean(filter.field) && filter.value != null && filter.value !== '';
  }
  return Boolean(filter.value);
}

function filterCriteria({ logicOperator, type, operator, value, field }: ResultsFilter) {
  return { logicOperator, type, operator, value, field };
}

export function serializeAppliedFilters(filters: ResultsFilter[]) {
  const applied = filters.filter(isFilterApplied).map(filterCriteria);
  return applied.length ? JSON.stringify(applied) : null;
}

function withFilterValues(filters: TableState['filters'], values: ResultsFilter[]) {
  return {
    filters: { ...filters, values, appliedCount: values.filter(isFilterApplied).length },
  };
}

type ForegroundEvalRequest = {
  query: EvalTableQuery;
  settled: Promise<void>;
  settle: () => void;
};

let nextFilterId = 0;
let foregroundEvalRequest: ForegroundEvalRequest | null = null;

function requestMetadata(evalId: string, signal: AbortSignal, key?: string) {
  const resource = key === undefined ? 'metadata-keys' : 'metadata-values';
  const url = new URL(`/eval/${evalId}/${resource}`, window.location.origin);
  if (key !== undefined) {
    url.searchParams.set('key', key);
  }
  for (const id of useResultsViewSettingsStore.getState().comparisonEvalIds) {
    url.searchParams.append('comparisonEvalIds', id);
  }
  return callApi(url.toString().replace(window.location.origin, ''), { signal });
}

export const useTableStore = create<TableState>()(
  subscribeWithSelector((set, get) => ({
    evalId: null,
    setEvalId: (evalId) =>
      set((state) => ({
        evalId,
        filteredMetrics: null,
        ...((!evalId || state.evalId !== evalId) && {
          table: null,
          config: null,
          author: null,
          activeEvalQuery: null,
          tableError: null,
        }),
      })),

    author: null,
    setAuthor: (author: string | null) => set(() => ({ author })),

    version: null,

    table: null,

    /**
     * Note: This method is only used when ratings are updated; therefore filters
     * are not updated.
     */
    setTable: (table: EvaluateTable | null) => {
      set((prevState) => ({
        table,
        highlightedResultsCount: computeHighlightCount(table),
        userRatedResultsCount: computeUserRatedCount(table),
        activeEvalQuery: table ? prevState.activeEvalQuery : null,
      }));
    },

    config: null,
    setConfig: (config: Partial<UnifiedConfig> | null) => set(() => ({ config })),

    filteredResultsCount: 0,
    totalResultsCount: 0,

    filteredMetrics: null,

    stats: null,

    highlightedResultsCount: 0,
    userRatedResultsCount: 0,

    isFetching: false,
    isStreaming: false,
    setIsStreaming: (isStreaming: boolean) => set(() => ({ isStreaming })),

    shouldHighlightSearchText: false,
    activeEvalQuery: null,
    tableError: null,

    fetchEvalData: async (id: string, options: FetchEvalOptions = {}) => {
      const {
        pageIndex = 0,
        pageSize = 50,
        filterMode = 'all',
        searchText = '',
        skipLoadingState = false,
        filters = [],
      } = options;

      const query: EvalTableQuery = {
        evalId: id,
        options: { pageIndex, pageSize, filterMode, searchText, filters },
      };
      const pendingForeground = foregroundEvalRequest;
      if (
        skipLoadingState &&
        pendingForeground?.query.evalId === id &&
        get().activeEvalQuery === pendingForeground.query &&
        JSON.stringify(pendingForeground.query.options) === JSON.stringify(query.options)
      ) {
        // Let the selected page commit before refreshing it. A failed refresh
        // must not discard an otherwise successful foreground page load.
        await pendingForeground.settled;
        if (get().activeEvalQuery !== pendingForeground.query) {
          return null;
        }
      }

      let request: ForegroundEvalRequest | null = null;
      if (!skipLoadingState) {
        let settle!: () => void;
        const settled = new Promise<void>((resolve) => {
          settle = resolve;
        });
        request = { query, settled, settle };
        foregroundEvalRequest = request;
      }

      const { comparisonEvalIds } = useResultsViewSettingsStore.getState();

      get().currentMetadataKeysRequest?.abort();
      set({
        activeEvalQuery: query,
        isFetching: skipLoadingState ? get().isFetching : true,
        shouldHighlightSearchText: false,
        // Clear previous metadata keys to prevent memory accumulation
        metadataKeys: [],
        metadataKeysError: false,
        currentMetadataKeysRequest: null,
        metadataValues: new Map(),
      });

      const fail = (status?: number) => {
        if (get().activeEvalQuery === query && (!skipLoadingState || !get().table)) {
          set({ tableError: status === 404 ? '404 Eval not found' : 'Unable to load evaluation' });
        }
        return null;
      };

      try {
        logger.debug('[EvalStore] Fetching eval table data', { evalId: id, options });

        const url = new URL(
          `/eval/${id}/table`,
          // URL constructor expects a valid url
          window.location.origin,
        );

        url.searchParams.set('offset', (pageIndex * pageSize).toString());
        url.searchParams.set('limit', pageSize.toString());
        url.searchParams.set('filterMode', filterMode);

        comparisonEvalIds.forEach((evalId) => {
          url.searchParams.append('comparisonEvalIds', evalId);
        });

        if (searchText) {
          url.searchParams.set('search', searchText);
        }

        filters.forEach((filter) => {
          url.searchParams.append('filter', JSON.stringify(filterCriteria(filter)));
        });

        // Remove the origin as it was only added to satisfy the URL constructor.
        const resp = await callApi(url.toString().replace(window.location.origin, ''));

        if (resp.ok) {
          const data = (await resp.json()) as EvalTableDTO;

          const redteam = data.config?.redteam;
          const policyIdToNameMap = await extractPolicyIdToNameMap(redteam?.plugins ?? []);

          // A socket refresh or page change may have started a newer request.
          if (get().activeEvalQuery !== query) {
            return data;
          }

          set((prevState) => ({
            evalId: id,
            table: data.table,
            tableError: null,
            filteredResultsCount: data.filteredCount,
            totalResultsCount: data.totalCount,
            highlightedResultsCount: computeHighlightCount(data.table),
            userRatedResultsCount: computeUserRatedCount(data.table),
            config: data.config,
            version: data.version,
            author: data.author,
            shouldHighlightSearchText: searchText !== '',
            // Store filtered metrics from backend (null when no filters or feature disabled)
            filteredMetrics: data.filteredMetrics || null,
            // Store evaluation-level stats including durationMs
            stats: data.stats || null,
            filters: {
              ...prevState.filters,
              options: {
                metric: computeAvailableMetrics(data.table),
                metadata: [],
                ...buildRedteamFilterOptions(redteam, policyIdToNameMap),
              },
              policyIdToNameMap,
            },
          }));

          // Metadata keys will be fetched lazily when user opens metadata filter dropdown

          return data;
        }

        return fail(resp.status);
      } catch (error) {
        console.error('Error fetching eval data:', error);
        if (get().activeEvalQuery === query) {
          set({
            isStreaming: false,
            currentMetadataKeysRequest: null,
          });
        }
        return fail();
      } finally {
        if (request) {
          if (foregroundEvalRequest === request) {
            foregroundEvalRequest = null;
            set({ isFetching: false });
          }
          request.settle();
        }
      }
    },

    filters: {
      values: [],
      appliedCount: 0,
      options: {
        metric: [],
        metadata: [],
      },
    },

    addFilter: (filter) => {
      const id = String(++nextFilterId);
      const { filters } = get();
      const { values } = filters;
      // The second row controls the operator once there is more than one filter.
      const logicOperator =
        filter.logicOperator ?? values[1]?.logicOperator ?? values[0]?.logicOperator ?? 'and';
      const row = { ...filter, id, logicOperator, field: filter.field, sortIndex: values.length };
      set(withFilterValues(filters, [...values, row]));
    },

    removeFilter: (id) => {
      const { filters } = get();
      const remaining = filters.values.filter((filter) => filter.id !== id);
      if (remaining.length !== filters.values.length) {
        const values = remaining.map((filter, sortIndex) => ({ ...filter, sortIndex }));
        set(withFilterValues(filters, values));
      }
    },

    resetFilters: () => set(withFilterValues(get().filters, [])),

    updateFilter: (filter) => {
      const { filters } = get();
      const sortIndex = filters.values.findIndex((row) => row.id === filter.id);
      if (sortIndex !== -1) {
        // A prior row may have been removed while this edit was pending.
        const values = [...filters.values];
        values[sortIndex] = { ...filter, sortIndex };
        set(withFilterValues(filters, values));
      }
    },

    updateAllFilterLogicOperators: (logicOperator) => {
      const { filters } = get();
      const values = filters.values.map((filter) => ({ ...filter, logicOperator }));
      set(withFilterValues(filters, values));
    },

    metadataKeys: [],
    metadataKeysError: false,
    currentMetadataKeysRequest: null,
    metadataValues: new Map(),

    fetchMetadataKeys: async (id) => {
      get().currentMetadataKeysRequest?.abort();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);
      set({ currentMetadataKeysRequest: controller, metadataKeysError: false });

      try {
        const resp = await requestMetadata(id, controller.signal);
        clearTimeout(timeout);
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
        }
        const data = await resp.json();
        const keys = data.keys.filter((key: string) => !HIDDEN_METADATA_KEYS.includes(key));
        if (get().currentMetadataKeysRequest === controller) {
          set({ metadataKeys: keys, currentMetadataKeysRequest: null });
        }
        return keys;
      } catch (error) {
        clearTimeout(timeout);
        const failed = (error as Error)?.name !== 'AbortError';
        if (failed) {
          console.error('Error fetching metadata keys:', error);
        }
        if (get().currentMetadataKeysRequest === controller) {
          set({ metadataKeysError: failed, currentMetadataKeysRequest: null });
        }
        return [];
      }
    },

    fetchMetadataValues: async (id, key) => {
      const field = key.trim();
      const cached = get().metadataValues.get(field);
      if (!field || cached?.status === 'ready') {
        return;
      }
      if (cached?.status === 'loading') {
        cached.controller.abort();
      }

      const request = { status: 'loading', controller: new AbortController() } as const;
      set({ metadataValues: new Map(get().metadataValues).set(field, request) });
      let result: MetadataValues;
      try {
        const resp = await requestMetadata(id, request.controller.signal, field);
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
        }
        const { values } = await resp.json();
        result = { status: 'ready', values: Array.isArray(values) ? values : [] };
      } catch {
        result = { status: 'error' };
      }

      // The table may have changed or a newer request may own this key.
      if (get().metadataValues.get(field) === request) {
        set({ metadataValues: new Map(get().metadataValues).set(field, result) });
      }
    },
  })),
);

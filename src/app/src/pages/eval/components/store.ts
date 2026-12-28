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
import { create } from 'zustand';
import { persist, subscribeWithSelector } from 'zustand/middleware';
import logger from '../../../../../logger';
import { hasHumanRating } from './utils';
import type { PolicyObject } from '@promptfoo/redteam/types';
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

function extractUniqueStrategyIds(strategies?: Array<string | { id: string }> | null): string[] {
  const strategyIds =
    strategies?.map((strategy) => (typeof strategy === 'string' ? strategy : strategy.id)) ?? [];

  // Filter out 'retry' - it's in the config but not user-facing in the UI
  return Array.from(new Set([...strategyIds, 'basic'])).filter((id) => id !== 'retry');
}

async function buildRedteamFilterOptions(redteam?: UnifiedConfig['redteam']) {
  const policyIdToNameMap: Record<PolicyObject['id'], PolicyObject['name']> = {};
  if (!redteam) {
    return { redteamOptions: {}, policyIdToNameMap };
  }

  const plugins = redteam.plugins ?? [];
  const policyPlugins = plugins.filter(
    (plugin) => typeof plugin !== 'string' && plugin.id === 'policy',
  );
  for (const [index, plugin] of policyPlugins.entries()) {
    const policy = plugin.config?.policy;
    if (!policy) {
      continue;
    }
    if (isValidPolicyObject(policy)) {
      policyIdToNameMap[policy.id] = policy.name;
    } else {
      // Legacy names are numbered among all policy plugins, even unconfigured ones.
      policyIdToNameMap[await makeInlinePolicyId(policy)] = makeDefaultPolicyName(index);
    }
  }

  return {
    redteamOptions: {
      plugin: Array.from(
        new Set(plugins.map((plugin) => (typeof plugin === 'string' ? plugin : plugin.id))),
      ),
      strategy: extractUniqueStrategyIds(redteam.strategies),
      severity: computeAvailableSeverities(plugins),
      policy: Object.keys(policyIdToNameMap).sort(),
    },
    policyIdToNameMap,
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
  skipSettingEvalId?: boolean;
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

export type ResultsFilterType =
  | 'metric'
  | 'metadata'
  | 'plugin'
  | 'strategy'
  | 'severity'
  | 'policy';

export type ResultsFilterOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'exists'
  | 'is_defined'
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export type ResultsFilter = {
  /**
   * A unique identifier for the filter.
   */
  id: string;
  type: ResultsFilterType;
  value: string;
  operator: ResultsFilterOperator;
  logicOperator: 'and' | 'or';
  /**
   * For metadata filters, this is the field name in the metadata object.
   * For metric filters, this is the metric key name.
   */
  field?: string;
  /**
   * The order in which this filter was added (for maintaining consistent ordering)
   */
  sortIndex: number;
};

interface TableState {
  evalId: string | null;
  setEvalId: (evalId: string) => void;

  author: string | null;
  setAuthor: (author: string | null) => void;

  table: EvaluateTable | null;
  setTable: (table: EvaluateTable | null) => void;

  config: Partial<UnifiedConfig> | null;
  setConfig: (config: Partial<UnifiedConfig> | null) => void;

  version: number | null;
  setVersion: (version: number) => void;

  filteredResultsCount: number;
  setFilteredResultsCount: (count: number) => void;

  highlightedResultsCount: number;
  userRatedResultsCount: number;

  totalResultsCount: number;
  setTotalResultsCount: (count: number) => void;

  /**
   * Filtered metrics calculated on the backend for the currently filtered dataset.
   * null when no filters are active or when the feature is disabled.
   * When present, components should use these metrics instead of prompt.metrics.
   */
  filteredMetrics: PromptMetrics[] | null;
  setFilteredMetrics: (metrics: PromptMetrics[] | null) => void;

  /**
   * Evaluation-level statistics including durationMs (wall-clock time).
   * Set automatically by fetchEvalData from API response.
   */
  stats: EvaluateStats | null;

  fetchEvalData: (id: string, options?: FetchEvalOptions) => Promise<EvalTableDTO | null>;
  activeEvalQuery: EvalTableQuery | null;
  isFetching: boolean;
  isStreaming: boolean;
  setIsStreaming: (isStreaming: boolean) => void;

  shouldHighlightSearchText: boolean;

  /**
   * Adds a new filter to the filters array.
   * @param filter - The filter to add.
   */
  addFilter: (filter: {
    type: ResultsFilterType;
    operator: ResultsFilter['operator'];
    value: string;
    logicOperator?: ResultsFilter['logicOperator'];
    field?: string;
  }) => void;

  /**
   * Removes a filter from the filters array.
   * @param id - The id of the filter to remove.
   */
  removeFilter: (id: ResultsFilter['id']) => void;

  /**
   * Removes all filters from the filters array.
   */
  removeAllFilters: () => void;

  /**
   * Resets all filters to their initial state.
   */
  resetFilters: () => void;

  /**
   * Updates a filter in the filters array.
   * @param filter - The filter to update.
   */
  updateFilter: (filter: ResultsFilter) => void;

  /**
   * Updates the logic operator for all filters
   * @param logicOperator - The logic operator to set for all filters
   */
  updateAllFilterLogicOperators: (logicOperator: ResultsFilter['logicOperator']) => void;

  filters: {
    /**
     * All filters, including unfinished drafts.
     */
    values: Record<ResultsFilter['id'], ResultsFilter>;
    /**
     * Number of entries in values that satisfy isFilterApplied.
     */
    appliedCount: number;
    /**
     * The options for each filter type.
     */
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
  metadataScope: string | null;
  metadataKeys: string[];
  metadataKeysLoading: boolean;
  metadataKeysError: boolean;
  fetchMetadataKeys: (id: string) => Promise<string[]>;
  currentMetadataKeysRequest: AbortController | null;

  metadataValues: Record<string, string[]>;
  metadataValuesLoading: Record<string, boolean>;
  metadataValuesError: Record<string, boolean>;
  fetchMetadataValues: (id: string, key: string) => Promise<string[]>;
  currentMetadataValuesRequests: Record<string, AbortController | null>;

  filterMode: EvalResultsFilterMode;
  setFilterMode: (filterMode: EvalResultsFilterMode) => void;
  resetFilterMode: () => void;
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
    return Boolean(filter.value && filter.field);
  }
  return Boolean(filter.value);
}

function withFilterValues(filters: TableState['filters'], values: TableState['filters']['values']) {
  return {
    filters: {
      ...filters,
      values,
      appliedCount: Object.values(values).filter(isFilterApplied).length,
    },
  };
}

const clearFilters = ({ filters }: TableState) => withFilterValues(filters, {});

type ForegroundEvalRequest = {
  query: EvalTableQuery;
  settled: Promise<void>;
  settle: () => void;
};

let foregroundEvalRequest: ForegroundEvalRequest | null = null;

function resetMetadata(current?: TableState, metadataScope: string | null = null) {
  current?.currentMetadataKeysRequest?.abort();
  for (const request of Object.values(current?.currentMetadataValuesRequests ?? {})) {
    request?.abort();
  }
  return {
    metadataScope,
    metadataKeys: [],
    metadataKeysLoading: false,
    metadataKeysError: false,
    currentMetadataKeysRequest: null,

    metadataValues: {},
    metadataValuesLoading: {},
    metadataValuesError: {},
    currentMetadataValuesRequests: {},
  };
}

// Cached values and pending reads belong to the combined set of evaluations.
function metadataFor(id: string, current: TableState) {
  const scope = JSON.stringify([id, ...useResultsViewSettingsStore.getState().comparisonEvalIds]);
  return current.metadataScope === scope ? current : resetMetadata(current, scope);
}

async function requestMetadata(
  id: string,
  controller: AbortController,
  key?: string,
): Promise<string[]> {
  const field = key ? 'values' : 'keys';
  const params = new URLSearchParams();
  if (key) {
    params.set('key', key);
  }
  for (const comparison of useResultsViewSettingsStore.getState().comparisonEvalIds) {
    params.append('comparisonEvalIds', comparison);
  }
  const query = params.toString();
  const path = `/eval/${encodeURIComponent(id)}/metadata-${field}${query ? '?' + query : ''}`;
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await callApi(path, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    const data = (await response.json())[field];
    controller.signal.throwIfAborted();
    if (!Array.isArray(data) || !data.every((item) => typeof item === 'string')) {
      throw new Error(`Invalid metadata ${field}`);
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

export const useTableStore = create<TableState>()(
  subscribeWithSelector((set, get) => ({
    evalId: null,
    setEvalId: (evalId: string) => set(() => ({ evalId, filteredMetrics: null })),

    author: null,
    setAuthor: (author: string | null) => set(() => ({ author })),

    version: null,
    setVersion: (version: number) => set(() => ({ version })),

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
        filters: prevState.filters,
      }));
    },

    config: null,
    setConfig: (config: Partial<UnifiedConfig> | null) => set(() => ({ config })),

    filteredResultsCount: 0,
    setFilteredResultsCount: (count: number) => set(() => ({ filteredResultsCount: count })),
    totalResultsCount: 0,
    setTotalResultsCount: (count: number) => set(() => ({ totalResultsCount: count })),

    filteredMetrics: null,
    setFilteredMetrics: (metrics: PromptMetrics[] | null) =>
      set(() => ({ filteredMetrics: metrics })),

    stats: null,

    highlightedResultsCount: 0,
    userRatedResultsCount: 0,

    isFetching: false,
    isStreaming: false,
    setIsStreaming: (isStreaming: boolean) => set(() => ({ isStreaming })),

    shouldHighlightSearchText: false,
    activeEvalQuery: null,

    fetchEvalData: async (id: string, options: FetchEvalOptions = {}) => {
      const {
        pageIndex = 0,
        pageSize = 50,
        // Default to current store value to keep initial load consistent with UI state
        filterMode = get().filterMode,
        searchText = '',
        skipSettingEvalId = false,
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

      set({
        activeEvalQuery: query,
        isFetching: skipLoadingState ? get().isFetching : true,
        shouldHighlightSearchText: false,
        ...resetMetadata(get()),
      });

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
          url.searchParams.append(
            'filter',
            JSON.stringify({
              logicOperator: filter.logicOperator,
              type: filter.type,
              operator: filter.operator,
              value: filter.value,
              field: filter.field,
            }),
          );
        });

        // Remove the origin as it was only added to satisfy the URL constructor.
        const resp = await callApi(url.toString().replace(window.location.origin, ''));

        if (resp.ok) {
          const data = (await resp.json()) as EvalTableDTO;

          const { redteamOptions, policyIdToNameMap } = await buildRedteamFilterOptions(
            data.config?.redteam,
          );

          // A socket refresh or page change may have started a newer request.
          if (get().activeEvalQuery !== query) {
            return data;
          }

          set((prevState) => ({
            table: data.table,
            filteredResultsCount: data.filteredCount,
            totalResultsCount: data.totalCount,
            highlightedResultsCount: computeHighlightCount(data.table),
            userRatedResultsCount: computeUserRatedCount(data.table),
            config: data.config,
            version: data.version,
            author: data.author,
            evalId: skipSettingEvalId ? get().evalId : id,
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
                ...redteamOptions,
              },
              policyIdToNameMap,
            },
          }));

          // Metadata keys will be fetched lazily when user opens metadata filter dropdown

          return data;
        }

        return null;
      } catch (error) {
        console.error('Error fetching eval data:', error);
        if (get().activeEvalQuery === query) {
          set({
            isStreaming: false,
            metadataKeysLoading: false,
            currentMetadataKeysRequest: null,
          });
        }
        return null;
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
      values: {},
      appliedCount: 0,
      options: {
        metric: [],
        metadata: [],
      },
    },

    addFilter: (filter) => {
      const filterId = crypto.randomUUID();

      set(({ filters }) => {
        const existing = Object.values(filters.values);
        // The second filter controls how the form combines filters.
        const logicOperator =
          filter.logicOperator ??
          existing.find((f) => f.sortIndex === 1)?.logicOperator ??
          existing[0]?.logicOperator ??
          'and';
        return withFilterValues(filters, {
          ...filters.values,
          [filterId]: {
            ...filter,
            id: filterId,
            logicOperator,
            field: filter.field,
            sortIndex: existing.length ? Math.max(...existing.map((f) => f.sortIndex)) + 1 : 0,
          },
        });
      });
    },

    removeFilter: (id) => {
      set(({ filters }) => {
        if (!filters.values[id]) {
          throw new TypeError('Unknown filter');
        }
        const values = { ...filters.values };
        delete values[id];

        // Keep the remaining sort indices consecutive.
        Object.values(values)
          .sort((a, b) => a.sortIndex - b.sortIndex)
          .forEach((filter, sortIndex) => {
            values[filter.id] = { ...filter, sortIndex };
          });
        return withFilterValues(filters, values);
      });
    },

    removeAllFilters: () => {
      set(clearFilters);
    },

    resetFilters: () => {
      set(clearFilters);
    },

    updateFilter: (filter) => {
      set(({ filters }) => {
        if (!filters.values[filter.id]) {
          throw new TypeError('Unknown filter');
        }
        return withFilterValues(filters, { ...filters.values, [filter.id]: filter });
      });
    },

    updateAllFilterLogicOperators: (logicOperator) => {
      set(({ filters }) => {
        const values = Object.fromEntries(
          Object.entries(filters.values).map(([id, filter]) => [id, { ...filter, logicOperator }]),
        );
        return withFilterValues(filters, values);
      });
    },

    ...resetMetadata(),
    fetchMetadataKeys: async (id) => {
      set(metadataFor(id, get()));
      get().currentMetadataKeysRequest?.abort();
      const controller = new AbortController();
      set({
        currentMetadataKeysRequest: controller,
        metadataKeysLoading: true,
        metadataKeysError: false,
      });

      try {
        const keys = (await requestMetadata(id, controller)).filter(
          (key) => !HIDDEN_METADATA_KEYS.includes(key),
        );
        if (get().currentMetadataKeysRequest !== controller) {
          return [];
        }
        set({ metadataKeys: keys, currentMetadataKeysRequest: null, metadataKeysLoading: false });
        return keys;
      } catch (error) {
        if (get().currentMetadataKeysRequest === controller) {
          const failed = (error as Error)?.name !== 'AbortError';
          if (failed) {
            console.error('Error fetching metadata keys:', error);
          }
          set({
            metadataKeysError: failed,
            currentMetadataKeysRequest: null,
            metadataKeysLoading: false,
          });
        }
        return [];
      }
    },

    fetchMetadataValues: async (evalId, key) => {
      const field = key.trim();
      if (!field) {
        return [];
      }
      set(metadataFor(evalId, get()));
      const current = get();
      if (Object.prototype.hasOwnProperty.call(current.metadataValues, field)) {
        return current.metadataValues[field];
      }

      current.currentMetadataValuesRequests[field]?.abort?.();
      const controller = new AbortController();
      const update = (loading: boolean, failed: boolean, values?: string[]) =>
        set((state) => ({
          currentMetadataValuesRequests: {
            ...state.currentMetadataValuesRequests,
            [field]: loading ? controller : null,
          },
          metadataValuesLoading: { ...state.metadataValuesLoading, [field]: loading },
          metadataValuesError: { ...state.metadataValuesError, [field]: failed },
          ...(values && { metadataValues: { ...state.metadataValues, [field]: values } }),
        }));
      update(true, false);
      try {
        const values = await requestMetadata(evalId, controller, field);
        if (get().currentMetadataValuesRequests[field] !== controller) {
          return [];
        }
        update(false, false, values);
        return values;
      } catch (error) {
        if (get().currentMetadataValuesRequests[field] === controller) {
          update(false, (error as Error)?.name !== 'AbortError');
        }
        return [];
      }
    },

    filterMode: 'all',
    setFilterMode: (filterMode: EvalResultsFilterMode) =>
      set((prevState) => ({ ...prevState, filterMode })),
    resetFilterMode: () => set((prevState) => ({ ...prevState, filterMode: 'all' })),
  })),
);

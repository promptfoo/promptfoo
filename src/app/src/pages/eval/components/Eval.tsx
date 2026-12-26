import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import EnterpriseBanner from '@app/components/EnterpriseBanner';
import { Alert } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import { Spinner } from '@app/components/ui/spinner';
import { IS_RUNNING_LOCALLY } from '@app/constants';
import { EVAL_ROUTES } from '@app/constants/routes';
import { ShiftKeyProvider } from '@app/contexts/ShiftKeyContext';
import { usePageMeta } from '@app/hooks/usePageMeta';
import useApiConfig from '@app/stores/apiConfig';
import { callApi } from '@app/utils/api';
import { type ResultLightweightWithLabel } from '@promptfoo/types';
import { useLocation, useNavigate } from 'react-router';
import { io as SocketIOClient } from 'socket.io-client';
import EmptyState from './EmptyState';
import ResultsView from './ResultsView';
import {
  isFilterApplied,
  resultsFilterSchema,
  useResultsViewSettingsStore,
  useTableStore,
} from './store';
import './Eval.css';

import { useToast } from '@app/hooks/useToast';
import logger from '../../../../../logger';
import { useFilterMode } from './FilterModeProvider';
import { buildEvalResultsLocation, parseEvalOutputPromptHash, useReplaceEvalParam } from './utils';

interface EvalOptions {
  /**
   * ID of a specific eval to load.
   */
  fetchId: string | null;
}

/** Payload the view-server socket emits on its 'init' / 'update' events. */
type EvalRefreshSignal = { deletedEvalIds?: string[]; evalId?: string } | null;

function parseFiltersParam(filtersParam: string | null) {
  if (!filtersParam) {
    return [];
  }

  try {
    return resultsFilterSchema
      .array()
      .parse(JSON.parse(filtersParam))
      .map((filter) => {
        // Older metric links stored the metric name in the value.
        if (filter.type === 'metric' && filter.operator === 'equals' && !filter.field) {
          return {
            ...filter,
            operator: 'is_defined' as const,
            field: String(filter.value),
            value: '',
          };
        }
        return filter.type === 'metadata' ? filter : { ...filter, value: String(filter.value) };
      });
  } catch {
    return null;
  }
}

/** True when a delete signal removed the displayed eval (or all evals, for a delete-all). */
function displayedEvalWasDeleted(
  displayedEvalId: string | null | undefined,
  deletedEvalIds: string[],
): boolean {
  return (
    deletedEvalIds.length === 0 ||
    (displayedEvalId ? deletedEvalIds.includes(displayedEvalId) : false)
  );
}

export default function Eval({ fetchId }: EvalOptions) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const replaceEvalParam = useReplaceEvalParam();
  const { apiBaseUrl } = useApiConfig();
  const { showToast } = useToast();

  const {
    table,
    tableError,
    activeEvalQuery,
    config,
    evalId,
    setEvalId,
    fetchEvalData,
    setIsStreaming,
  } = useTableStore();

  const { filterMode } = useFilterMode();

  const { setInComparisonMode, setComparisonEvalIds } = useResultsViewSettingsStore();

  // ================================
  // State
  // ================================

  const discovery = useRef(new AbortController());
  const [failed, setFailed] = useState(false);
  const [recentEvals, setRecentEvals] = useState<ResultLightweightWithLabel[]>([]);
  const [defaultEvalId, setDefaultEvalId] = useState<string | undefined>(undefined);
  const isHydratingFiltersRef = useRef(false);

  // ================================
  // Handlers
  // ================================

  const fetchRecentFileEvals = async ({
    reportFailure = true,
  }: {
    reportFailure?: boolean;
  } = {}) => {
    const { signal } = discovery.current;
    try {
      const resp = await callApi('/results', { cache: 'no-store', signal });
      if (resp.ok) {
        const { data } = (await resp.json()) as { data: ResultLightweightWithLabel[] };
        if (!signal.aborted) {
          setRecentEvals(data);
          return data;
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        logger.error('[Eval] Error loading recent evaluations', { error });
      }
    }
    if (reportFailure && !signal.aborted) {
      setFailed(true);
    }
  };

  const loadEvalById = useCallback(
    async (id: string, isBackgroundUpdate = false) => {
      const { filters, activeEvalQuery } = useTableStore.getState();
      const options =
        isBackgroundUpdate && activeEvalQuery?.evalId === id
          ? activeEvalQuery.options
          : {
              filterMode,
              searchText: new URLSearchParams(window.location.search).get('search') ?? '',
              filters: filters.values.filter(isFilterApplied),
            };

      const data = await fetchEvalData(id, { ...options, skipLoadingState: isBackgroundUpdate });
      return Boolean(data && useTableStore.getState().table === data.table);
    },
    [fetchEvalData, filterMode],
  );

  const clearEvalState = useCallback(() => {
    setFailed(false);
    setEvalId('');
  }, [setEvalId]);

  // Reload the displayed table in the background, suppressing the page-level loading
  // flash. Streaming is scoped to the actual reload so signals that don't change the
  // current view (e.g. a scoped update for a different pinned eval) never toggle the
  // streaming indicator.
  const reloadInBackground = async (id: string) => {
    setIsStreaming(true);
    try {
      await loadEvalById(id, true);
    } finally {
      setIsStreaming(false);
    }
  };

  /**
   * Populates the table store from a websocket signal. Explicit /eval/:id routes stay
   * pinned (they only reload when their own eval changes), while the root /eval route
   * follows the latest eval. Held in a ref (below) so the socket effect never has to tear
   * down and reopen the connection when this handler's dependencies (e.g. filterMode via
   * loadEvalById, or fetchId on navigation) change.
   */
  const handleResultsFile = async (data: EvalRefreshSignal) => {
    if (!data) {
      logger.debug('[Eval] No eval data available', {});
      clearEvalState();
      return;
    }

    const { signal } = discovery.current;
    const { deletedEvalIds, evalId: scopedEvalId } = data;

    // Pinned /eval/:id route + a scoped update for THIS eval: reload it directly via
    // /eval/:id/table. The recent-evals list is only needed for the dropdown, so fetch it
    // concurrently and don't let a transient /api/results failure drop the pinned eval's refresh.
    if (fetchId && deletedEvalIds === undefined && scopedEvalId === fetchId) {
      const [recents] = await Promise.all([
        fetchRecentFileEvals({ reportFailure: false }),
        reloadInBackground(fetchId),
      ]);
      if (!signal.aborted && recents?.length) {
        setDefaultEvalId(recents[0].evalId);
      }
      return;
    }

    const newRecentEvals = await fetchRecentFileEvals({ reportFailure: false });
    if (signal.aborted) {
      return;
    }
    const displayed = fetchId ?? useTableStore.getState().evalId;
    const deleted = deletedEvalIds && displayedEvalWasDeleted(displayed, deletedEvalIds);
    if (!newRecentEvals && !deleted) {
      return;
    }
    const latest = newRecentEvals?.[0]?.evalId;
    setDefaultEvalId(latest);
    if (!latest) {
      clearEvalState();
    }
    // A pin follows the latest evaluation only when it no longer exists.
    if (fetchId && (deleted || !latest)) {
      navigate(latest ? EVAL_ROUTES.DETAIL(latest) : EVAL_ROUTES.ROOT, { replace: true });
    }
    if (fetchId || !latest || (deletedEvalIds && !deleted)) {
      return;
    }
    const updated = deleted ? latest : (scopedEvalId ?? latest);
    if (updated === latest || updated === displayed) {
      await reloadInBackground(updated);
    }
  };

  // Keep the latest handler in a ref so the socket effect only depends on the connection
  // target (apiBaseUrl) plus the stable setIsStreaming setter — never on filterMode/fetchId.
  const handleResultsFileRef = useRef(handleResultsFile);
  handleResultsFileRef.current = handleResultsFile;

  // Push a new entry so Back restores the previous evaluation's row and dialog.
  const handleRecentEvalSelection = useCallback(
    (id: string) => {
      navigate(buildEvalResultsLocation(EVAL_ROUTES.DETAIL(id), search));
    },
    [navigate, search],
  );

  // ================================
  // Effects
  // ================================

  /**
   * Listens for changes to the filters state. Updates the URL query string with the new filters.
   */
  useEffect(() => {
    const unsubscribe = useTableStore.subscribe(
      (state) => state.filters,
      (_filters, previousFilters) => {
        // A table response updates filter options, not the criteria in the link.
        if (isHydratingFiltersRef.current || _filters.values === previousFilters.values) {
          return;
        }

        // Read the search params from the URL. Does not use the hook to avoid re-running when the search params change.
        const _searchParams = new URLSearchParams(window.location.search);

        // Do search params need to be removed?
        if (_filters.appliedCount === 0) {
          const didClearAppliedFilters = previousFilters.appliedCount > 0;
          // Clearing an applied filter invalidates row hints even without a filter in the URL.
          if (
            didClearAppliedFilters &&
            (_searchParams.has('filter') ||
              _searchParams.has('rowId') ||
              parseEvalOutputPromptHash(window.location.hash) !== null)
          ) {
            replaceEvalParam('filter', null);
          }
        } else if (_filters.appliedCount > 0) {
          // Serialize the filters to a JSON string
          const serializedFilters = JSON.stringify(_filters.values);
          // Check whether the serialized filters are already in the search params
          if (_searchParams.get('filter') !== serializedFilters) {
            replaceEvalParam('filter', serializedFilters);
          }
        }
      },
    );
    return () => unsubscribe();
  }, [replaceEvalParam]);

  // IDs are only unique within a server.
  // biome-ignore lint/correctness/useExhaustiveDependencies: invalidate the store on server changes
  useLayoutEffect(() => {
    setEvalId(null);
    setRecentEvals([]);
    setDefaultEvalId(undefined);
  }, [apiBaseUrl, setEvalId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on route or server changes
  useLayoutEffect(() => {
    const controller = new AbortController();
    discovery.current = controller;
    setInComparisonMode(false);
    setComparisonEvalIds([]);
    return () => controller.abort();
  }, [apiBaseUrl, fetchId, setInComparisonMode, setComparisonEvalIds]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    const _searchParams = new URLSearchParams(window.location.search);

    // Use getState() to avoid adding functions to dependencies
    const { resetFilters: doResetFilters, addFilter: doAddFilter } = useTableStore.getState();

    setFailed(false);

    const filters = parseFiltersParam(_searchParams.get('filter'));

    isHydratingFiltersRef.current = true;
    try {
      doResetFilters();
      filters?.forEach((filter) => {
        doAddFilter(filter);
      });
    } finally {
      isHydratingFiltersRef.current = false;
    }

    if (!filters) {
      showToast('Invalid filters in the URL were ignored', 'error');
    }

    const load = async () => {
      let id = fetchId;
      if (!id) {
        if (IS_RUNNING_LOCALLY && !useTableStore.getState().activeEvalQuery) {
          return; // The socket supplies the latest evaluation.
        }
        const evals = await fetchRecentFileEvals();
        if (!evals) {
          return;
        }
        if (!evals.length) {
          clearEvalState();
          return;
        }
        id = evals[0].evalId;
      }
      if (await loadEvalById(id)) {
        setDefaultEvalId(id);
        if (fetchId) {
          fetchRecentFileEvals({ reportFailure: false });
        }
      }
    };
    load();
  }, [apiBaseUrl, clearEvalState, fetchId, loadEvalById]);

  // The websocket only needs to be rebuilt when its connection target (apiBaseUrl) changes.
  // The message handler is read from handleResultsFileRef, so filterMode / fetchId / eval
  // navigation update the handler in place instead of tearing down and reopening the socket
  // (which would otherwise drop signals during the reconnect gap).
  useEffect(() => {
    if (!IS_RUNNING_LOCALLY) {
      return;
    }

    logger.debug('[Eval] Using local server websocket', {});

    // Determine socket path based on deployment configuration:
    // - If apiBaseUrl points to a different origin, use default /socket.io (remote server manages its own)
    // - If apiBaseUrl has a path component on same origin, derive socket path from it
    // - If no apiBaseUrl, use VITE_PUBLIC_BASENAME for same-origin reverse proxy deployments
    let socketPath = '/socket.io';
    let socketUrl = '';

    if (apiBaseUrl) {
      try {
        const url = new URL(apiBaseUrl, window.location.origin);
        const isSameOrigin = url.origin === window.location.origin;
        if (isSameOrigin && url.pathname !== '/') {
          // Same origin with path prefix - derive socket path from API base
          socketPath = `${url.pathname.replace(/\/$/, '')}/socket.io`;
        }
        // For different origins, use default /socket.io and connect to that host
        socketUrl = isSameOrigin ? '' : apiBaseUrl;
      } catch {
        // Invalid URL, fall back to defaults
      }
    } else {
      // No apiBaseUrl - use build-time base path for same-origin deployment
      const basePath = import.meta.env.VITE_PUBLIC_BASENAME || '';
      if (basePath) {
        socketPath = `${basePath}/socket.io`;
      }
    }

    const socket = SocketIOClient(socketUrl, { path: socketPath });

    // socket.io does not await event handlers, so two quickly-emitted events (e.g. the delete
    // and update components of one coalesced signal, or several back-to-back scoped updates)
    // would otherwise run their async table reloads concurrently — and whichever DB response
    // landed last, possibly an OLDER eval's, would win the table. Serialize the handler runs so
    // events apply in arrival order. The returned promise lets tests await the queued work.
    let connected = true;
    let pending: Promise<void> = Promise.resolve();
    const enqueue = (data: EvalRefreshSignal): Promise<void> => {
      pending = pending
        .then(() => (connected ? handleResultsFileRef.current(data) : undefined))
        .catch((error) => {
          logger.error('[Eval] Error handling socket update', { error });
        });
      return pending;
    };

    socket
      .on('init', (data) => {
        logger.debug('[Eval] Initialized socket connection', { data });
        return enqueue(data);
      })
      /**
       * The user has run `promptfoo eval` and a new latest eval
       * result has been received.
       */
      .on('update', (data) => {
        logger.debug('[Eval] Received data update', { data });
        return enqueue(data);
      });

    return () => {
      connected = false;
      socket.disconnect();
      setIsStreaming(false);
    };
  }, [apiBaseUrl, setIsStreaming]);

  usePageMeta({
    title: config?.description || evalId || 'Eval',
    description: 'View evaluation results',
  });

  if (failed || (tableError && (!table || activeEvalQuery?.evalId !== evalId))) {
    return <div className="notice">{tableError ?? 'Unable to load evaluations'}</div>;
  }

  if (!table && evalId !== '') {
    return (
      <div className="notice">
        <div>
          <Spinner className="size-5" />
        </div>
        <div>Waiting for eval data</div>
      </div>
    );
  }

  if (!table) {
    return <EmptyState />;
  }

  // Check if this is a redteam eval
  const isRedteam = config?.redteam !== undefined;

  return (
    <ShiftKeyProvider>
      {tableError && activeEvalQuery && (
        <Alert variant="warning">
          Could not update results. Showing the last successful table.
          <Button
            variant="outline"
            size="sm"
            onClick={() => fetchEvalData(activeEvalQuery.evalId, activeEvalQuery.options)}
          >
            Retry
          </Button>
        </Alert>
      )}
      {isRedteam && evalId && <EnterpriseBanner evalId={evalId} className="mb-4 mt-4 mx-4" />}
      <ResultsView
        requestedEvalId={fetchId}
        defaultEvalId={defaultEvalId}
        recentEvals={recentEvals}
        onRecentEvalSelected={handleRecentEvalSelection}
      />
    </ShiftKeyProvider>
  );
}

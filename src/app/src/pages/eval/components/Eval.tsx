import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';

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
  parseFiltersParam,
  serializeAppliedFilters,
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

/** True when a delete signal removed the displayed eval (or all evals, for a delete-all). */
function displayedEvalWasDeleted(id: string | null, deletedIds?: string[]): boolean {
  return (
    deletedIds !== undefined &&
    (deletedIds.length === 0 || (id !== null && deletedIds.includes(id)))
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

  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [recentEvals, setRecentEvals] = useState<ResultLightweightWithLabel[]>([]);
  const filterParam = new URLSearchParams(search).get('filter');
  const discovery = useRef<AbortController | null>(null);

  // Loading another table unmounts the picker. Preserve keyboard focus across Back.
  const restoreFocus = useRef(false);
  const pickerRef = useCallback((picker: HTMLButtonElement | null) => {
    if (!picker) {
      return;
    }
    if (restoreFocus.current && document.activeElement === document.body) {
      picker.focus();
    }
    return () => {
      restoreFocus.current = document.activeElement === picker;
    };
  }, []);

  // Evaluation IDs are scoped to the server.
  // biome-ignore lint/correctness/useExhaustiveDependencies: invalidate on a server switch
  useLayoutEffect(() => {
    setEvalId(null);
    setRecentEvals([]);
  }, [apiBaseUrl, setEvalId]);

  // ================================
  // Handlers
  // ================================

  const fetchRecentFileEvals = async () => {
    const signal = discovery.current?.signal;
    try {
      const resp = await callApi('/results', { cache: 'no-store', signal });
      if (!resp.ok) {
        return;
      }
      const { data } = (await resp.json()) as { data: ResultLightweightWithLabel[] };
      if (!signal?.aborted) {
        setRecentEvals(data);
      }
      return data;
    } catch (error) {
      if (!signal?.aborted) {
        logger.warn('Error loading recent evaluations', { error });
      }
    }
  };

  /**
   * Triggers the fetching of a specific eval by id. Eval data is populated in the table store.
   *
   * @param {string} id - The eval ID to load
   * @param {boolean} isBackgroundUpdate - Whether this is a background update (e.g., from socket) that shouldn't show loading state
   * @returns {Boolean} Whether the eval was loaded successfully.
   */
  const loadEvalById = useEffectEvent(async (id: string, isBackgroundUpdate = false) => {
    const { evalId: currentId, filters, activeEvalQuery } = useTableStore.getState();
    if (currentId !== id) {
      setEvalId(id);
    }
    const queryOptions =
      isBackgroundUpdate && activeEvalQuery?.evalId === id
        ? activeEvalQuery.options
        : {
            searchText: new URLSearchParams(search).get('search') ?? '',
            filters: filters.values.filter(isFilterApplied),
          };
    const data = await fetchEvalData(id, {
      ...queryOptions,
      filterMode,
      skipLoadingState: isBackgroundUpdate,
    });
    return Boolean(data);
  });

  const clearEvalState = () => setEvalId('');

  // Explicit routes stay pinned. Only the root route follows the latest eval.
  const handleResultsFile = useEffectEvent(async (data: EvalRefreshSignal) => {
    if (!data) {
      logger.debug('[Eval] No eval data available', {});
      clearEvalState();
      return;
    }

    const { deletedEvalIds } = data;
    const scopedEvalId = deletedEvalIds ? undefined : data.evalId;

    // Reload the displayed table in the background, suppressing the page-level loading
    // flash. Streaming is scoped to the actual reload so signals that don't change the
    // current view (e.g. a scoped update for a different pinned eval) never toggle the
    // streaming indicator. loadEvalById sets the eval id itself.
    const reloadInBackground = async (id: string) => {
      setIsStreaming(true);
      try {
        await loadEvalById(id, true);
      } finally {
        setIsStreaming(false);
      }
    };

    // Pinned /eval/:id route + a scoped update for THIS eval: reload it directly via
    // /eval/:id/table. The recent-evals list is only needed for the dropdown, so fetch it
    // concurrently and don't let a transient /api/results failure drop the pinned eval's refresh.
    if (fetchId && scopedEvalId === fetchId) {
      await Promise.all([fetchRecentFileEvals(), reloadInBackground(fetchId)]);
      return;
    }

    const signal = discovery.current?.signal;
    const newRecentEvals = await fetchRecentFileEvals();
    if (signal?.aborted) {
      return;
    }
    // A temporary recents failure only invalidates an eval we know was deleted.
    const displayedEvalId = fetchId ?? useTableStore.getState().evalId;
    const deleted = displayedEvalWasDeleted(displayedEvalId, deletedEvalIds);
    if (!newRecentEvals && !deleted) {
      return;
    }
    if (!newRecentEvals?.length) {
      clearEvalState();
      if (fetchId) {
        navigate(EVAL_ROUTES.ROOT, { replace: true });
      }
      return;
    }

    const latestEvalId = newRecentEvals[0].evalId;

    if (deleted && fetchId) {
      navigate(EVAL_ROUTES.DETAIL(latestEvalId), { replace: true });
      return;
    }
    if (fetchId || (deletedEvalIds && !deleted)) {
      return;
    }

    // Only the root follows new results. Ignore updates to unrelated older evals.
    const id = scopedEvalId ?? latestEvalId;
    if (id === displayedEvalId || id === latestEvalId) {
      await reloadInBackground(id);
    }
  });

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

  const writeFilters = useEffectEvent((param: string | null) => {
    const params = new URLSearchParams(window.location.search);
    if (
      param ||
      params.has('filter') ||
      params.has('rowId') ||
      parseEvalOutputPromptHash(window.location.hash)
    ) {
      replaceEvalParam('filter', param);
    }
  });

  useEffect(() => {
    const state = useTableStore.getState();
    // Hydrate before subscribing so navigation never rewrites a shared link.
    // An edit echoed by the router should keep row identities and unfinished filters.
    if (
      (fetchId && state.evalId !== fetchId) ||
      serializeAppliedFilters(state.filters.values) !== filterParam
    ) {
      const filters = parseFiltersParam(filterParam);
      state.resetFilters();
      filters?.forEach(state.addFilter);
      if (!filters) {
        showToast('Ignoring invalid filters in the URL', 'error');
        writeFilters(null);
      }
    }

    return useTableStore.subscribe(
      (state) => state.filters.values,
      (filters, previous) => {
        const applied = serializeAppliedFilters(filters);
        if (applied !== serializeAppliedFilters(previous)) {
          writeFilters(applied);
        }
      },
    );
  }, [fetchId, filterParam, showToast]);

  // The table owns subsequent page and filter requests.
  // biome-ignore lint/correctness/useExhaustiveDependencies: restart on route or server changes and explicit retries.
  useEffect(() => {
    const controller = new AbortController();
    discovery.current = controller;
    setFailed(false);
    setInComparisonMode(false);
    setComparisonEvalIds([]);
    if (!attempt && !fetchId && IS_RUNNING_LOCALLY && !useTableStore.getState().activeEvalQuery) {
      return () => controller.abort();
    }

    const run = async () => {
      let id = fetchId;
      if (!id) {
        const evals = await fetchRecentFileEvals();
        if (controller.signal.aborted) {
          return;
        }
        if (!evals?.length) {
          setFailed(!evals);
          clearEvalState();
          return;
        }
        id = evals[0].evalId;
      }

      const success = await loadEvalById(id);
      if (controller.signal.aborted || useTableStore.getState().evalId !== id) {
        return;
      }
      if (success && fetchId) {
        void fetchRecentFileEvals();
      }
    };
    void run();
    return () => controller.abort();
  }, [apiBaseUrl, fetchId, attempt]);

  // Changing filters or navigating to a different eval must not reconnect the socket.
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
        .then(() => (connected ? handleResultsFile(data) : undefined))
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
    return (
      <div className="notice" role="alert">
        <div>{tableError ?? 'Unable to load evaluations'}</div>
        <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>
          Retry
        </Button>
      </div>
    );
  }

  if (evalId !== '' && (!table || (fetchId && fetchId !== evalId))) {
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
        pickerRef={pickerRef}
        recentEvals={recentEvals}
        onRecentEvalSelected={handleRecentEvalSelection}
      />
    </ShiftKeyProvider>
  );
}

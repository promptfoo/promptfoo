import { useEffect, useState } from 'react';

import { callApi } from '@app/utils/api';

export function useCatalog<T>(resource: 'datasets' | 'history' | 'prompts') {
  const [result, setResult] = useState<{ data: T[]; error: string | null }>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    async function load() {
      try {
        const response = await callApi(`/${resource}`, { signal });
        if (!response.ok) {
          throw new Error(`Server error (${response.status})`);
        }
        const body = await response.json();
        if (!Array.isArray(body?.data)) {
          throw new Error('Expected a catalog array');
        }
        if (!signal.aborted) {
          setResult({ data: body.data, error: null });
        }
      } catch (err) {
        if (!signal.aborted) {
          const label = resource === 'history' ? 'history data' : resource;
          setResult({ data: [], error: `Failed to load ${label}. Please try again.` });
          console.error(`Failed to fetch ${resource}:`, err);
        }
      }
    }
    load();
    return () => controller.abort();
  }, [resource]);

  return { data: result?.data ?? [], isLoading: !result, error: result?.error ?? null };
}

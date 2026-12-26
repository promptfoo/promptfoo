import { useEffect, useState } from 'react';

import { callApi } from '@app/utils/api';

type Resource = 'prompts' | 'datasets' | 'history';

export function useCatalog<Row>(resource: Resource) {
  const [result, setResult] = useState<{ resource: Resource; data: Row[]; error?: string }>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await callApi(`/${resource}`, { signal });
        if (!response.ok) {
          throw new Error(`Server error (${response.status})`);
        }
        const { data } = await response.json();
        if (!Array.isArray(data)) {
          throw new Error('Expected an array of catalog entries');
        }
        if (!signal.aborted) {
          setResult({ resource, data });
        }
      } catch (error) {
        if (!signal.aborted) {
          const label = resource === 'history' ? 'history data' : resource;
          setResult({ resource, data: [], error: `Failed to load ${label}. Please try again.` });
          console.error(`Failed to fetch ${resource}:`, error);
        }
      }
    }

    void load();
    return () => controller.abort();
  }, [resource]);

  const current = result?.resource === resource ? result : undefined;
  return { data: current?.data ?? [], isLoading: !current, error: current?.error ?? null };
}

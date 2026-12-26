import { useEffect, useState } from 'react';

import { callApi } from '@app/utils/api';

export function useCatalog<T>(resource: 'datasets' | 'history' | 'prompts') {
  const [data, setData] = useState<T[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function load() {
      setIsLoading(true);
      setError(null);
      try {
        const response = await callApi(`/${resource}`);
        if (!response.ok) {
          throw new Error(`Server error (${response.status})`);
        }
        const body = await response.json();
        if (body?.data) {
          setData(body.data);
        }
      } catch (err) {
        const label = resource === 'history' ? 'history data' : resource;
        setError(`Failed to load ${label}. Please try again.`);
        console.error(`Failed to fetch ${resource}:`, err);
      } finally {
        setIsLoading(false);
      }
    }
    load();
  }, [resource]);

  return { data, isLoading, error };
}

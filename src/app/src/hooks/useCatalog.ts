import { useEffect, useState } from 'react';

import { callApi } from '@app/utils/api';

export function useCatalog<Row>(resource: 'prompts' | 'datasets' | 'history') {
  const [data, setData] = useState<Row[]>([]);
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
        const result = await response.json();
        if (result?.data) {
          setData(result.data);
        }
      } catch (error) {
        const label = resource === 'history' ? 'history data' : resource;
        setError(`Failed to load ${label}. Please try again.`);
        console.error(`Failed to fetch ${resource}:`, error);
      } finally {
        setIsLoading(false);
      }
    }

    void load();
  }, [resource]);

  return { data, isLoading, error };
}

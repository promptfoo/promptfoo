import { callApi } from '../api';

export type DownloadFormat = 'csv' | 'json';

export async function downloadResultsFile(evalId: string, format: DownloadFormat): Promise<Blob> {
  const response = await callApi(`/eval/${evalId}/table?format=${format}`, {
    method: 'GET',
  });

  if (!response.ok) {
    let errorMessage: string;
    try {
      const errorText = await response.text();
      // Try to parse as JSON first for structured error messages
      try {
        const errorJson = JSON.parse(errorText);
        errorMessage = errorJson.error || errorJson.message || errorText;
      } catch {
        // If not JSON, use the text as-is
        errorMessage = errorText || `HTTP ${response.status}: ${response.statusText}`;
      }
    } catch {
      // If we can't read the response body, provide a meaningful fallback
      errorMessage = `HTTP ${response.status}: ${response.statusText || 'Request failed'}`;
    }

    throw new Error(errorMessage);
  }

  return response.blob();
}

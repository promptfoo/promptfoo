import { callApi } from '../api';

export type DownloadFormat = 'csv' | 'json';

export async function downloadResultsFile(evalId: string, format: DownloadFormat): Promise<Blob> {
  const response = await callApi(`/eval/${evalId}/table?format=${format}`, {
    method: 'GET',
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = text || `HTTP ${response.status}: ${response.statusText || 'Request failed'}`;
    try {
      const { error, message: detail } = JSON.parse(text);
      message =
        (typeof error === 'string' && error) || (typeof detail === 'string' && detail) || message;
    } catch {
      // A proxy can return plain text instead of the API's JSON error.
    }
    throw new Error(message);
  }

  return response.blob();
}

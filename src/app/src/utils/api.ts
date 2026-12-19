import useApiConfig from '@app/stores/apiConfig';
import type { GetUserIdResponse, GetUserResponse } from '@promptfoo/contracts';
import type { UpdateEvalAuthorResponse } from '@promptfoo/types/api/eval';

export function getApiBaseUrl(apiBaseUrl = useApiConfig.getState().apiBaseUrl): string {
  if (apiBaseUrl) {
    return apiBaseUrl.replace(/\/$/, '');
  }
  // Use base path from build-time config for local deployments behind reverse proxy
  return import.meta.env.VITE_PUBLIC_BASENAME || '';
}

export async function callApi(
  path: string,
  options: RequestInit = {},
  apiBaseUrl = getApiBaseUrl(),
): Promise<Response> {
  return fetch(`${apiBaseUrl}/api${path}`, options);
}

export async function fetchUserEmail(): Promise<string | null> {
  try {
    const response = await callApi('/user/email', {
      method: 'GET',
    });

    if (!response.ok) {
      throw new Error('Failed to fetch user email');
    }

    const data: GetUserResponse = await response.json();
    return data.email;
  } catch (error) {
    console.error('Error fetching user email:', error);
    return null;
  }
}

export async function fetchUserId(): Promise<string | null> {
  try {
    const response = await callApi('/user/id', {
      method: 'GET',
    });

    if (!response.ok) {
      throw new Error('Failed to fetch user ID');
    }

    const data: GetUserIdResponse = await response.json();
    return data.id;
  } catch (error) {
    console.error('Error fetching user ID:', error);
    return null;
  }
}

// Edits can overlap when the user leaves an eval and returns while a save is pending.
const authorWrites = new Map<string, Promise<Response>>();

export async function updateEvalAuthor(
  evalId: string,
  author: string,
): Promise<UpdateEvalAuthorResponse> {
  const base = getApiBaseUrl();
  const path = `/eval/${evalId}/author`;
  const key = base + path;
  const send = () =>
    callApi(
      path,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author }),
      },
      base,
    );

  const previous = authorWrites.get(key);
  const request = previous ? previous.then(send, send) : send();
  authorWrites.set(key, request);
  try {
    const response = await request;
    if (!response.ok) {
      throw new Error('Failed to update eval author');
    }
    return response.json();
  } finally {
    if (authorWrites.get(key) === request) {
      authorWrites.delete(key);
    }
  }
}

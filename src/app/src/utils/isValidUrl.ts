export function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export const isValidUrl = (value: string): boolean => parseUrl(value) !== null;

export const isHttpUrl = (url: URL): boolean =>
  url.protocol === 'http:' || url.protocol === 'https:';

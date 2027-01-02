export function encodeUtf8ToBase64(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Convert text to camelCase
 */
export function toCamelCase(text: string): string {
  const trimmedText = text.trim();
  const words = trimmedText.split(/\s+/); // Split on any whitespace
  return words
    .map((word, index) => {
      const match = word.match(/^([a-zA-Z0-9]+)(.*)$/);
      if (!match) {
        return word;
      }
      const baseWord = match[1];
      const punctuation = match[2];
      const transformed =
        index === 0
          ? baseWord.toLowerCase()
          : baseWord.charAt(0).toUpperCase() + baseWord.slice(1).toLowerCase();
      return transformed + punctuation;
    })
    .join('');
}

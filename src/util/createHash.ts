import { createHash } from 'crypto';

export function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

// Keep a template tied to its variable, position and value across JSON round
// trips. Loading a saved config must never authorize file or package references.
export function templateChoiceId(name: string, index: number, item: unknown) {
  if (typeof item === 'string' && /\{[{%#]/.test(item) && !/^(?:file:\/\/|package:)/.test(item)) {
    return createHash('sha256')
      .update(JSON.stringify([name, index, item]))
      .digest('base64url');
  }
}

export function randomSequence(length: number = 3): string {
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return result;
}

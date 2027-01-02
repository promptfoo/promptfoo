import { expect } from 'vitest';

export function failureContaining(reason: string) {
  return { pass: false, reason: expect.stringContaining(reason) };
}

export function errorContaining(message: string) {
  return { error: expect.stringContaining(message) };
}

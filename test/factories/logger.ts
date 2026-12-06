import { vi } from 'vitest';
import type { Mock } from 'vitest';

type LoggerModule = { default: Record<'debug' | 'info' | 'warn' | 'error', Mock> };

export function createWarningLoggerModule(): { default: Omit<LoggerModule['default'], 'info'> } {
  return {
    default: {
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
}

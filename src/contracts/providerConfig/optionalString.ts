import { z } from 'zod';

export function optionalString(description: string) {
  return z.string().optional().describe(description);
}

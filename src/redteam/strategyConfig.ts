import { z } from 'zod';

export const StrategyConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    plugins: z.array(z.string()).optional(),
    numTests: z.number().int().min(0).finite().optional(),
  })
  .catchall(z.unknown());

export type StrategyConfig = z.infer<typeof StrategyConfigSchema>;

export type RedteamStrategyObject = {
  id: string;
  /** Generated scopes enumerate concrete plugin IDs, including any selected children. */
  exactTargets?: boolean;
  config?: StrategyConfig;
};

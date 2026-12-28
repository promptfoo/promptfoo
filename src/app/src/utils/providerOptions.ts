import { ProviderOptionsSchema } from '@promptfoo/validators/providers';
import { isRecord } from './isRecord';

const providerOptionKeys = new Set(Object.keys(ProviderOptionsSchema.shape));

export const isProviderOptionsMap = (
  value: unknown,
): value is Record<string, Record<string, unknown>> =>
  isRecord(value) &&
  Object.keys(value).some((key) => !providerOptionKeys.has(key)) &&
  Object.values(value).every(isRecord);

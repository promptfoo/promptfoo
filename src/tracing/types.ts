import type { TraceData, TraceSpan } from '../types/tracing';

export type { TraceData, TraceSpan };

export interface ParsedTrace {
  traceId: string;
  span: TraceSpan;
}

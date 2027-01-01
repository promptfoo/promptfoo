import { context, propagation, trace } from '@opentelemetry/api';

export function disableTracingGlobals() {
  trace.disable();
  context.disable();
  propagation.disable();
}

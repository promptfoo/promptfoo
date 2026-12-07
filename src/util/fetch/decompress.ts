import { type Dispatcher, interceptors } from 'undici';

/** Create the required decoder without exposing undici's internal API notice to CLI users. */
export function createDecompressionInterceptor(): Dispatcher.DispatchInterceptor {
  const originalEmitWarning = process.emitWarning;
  // undici emits this notice synchronously when its factory is first called.
  // Keep the filter scoped to that call so unrelated runtime warnings still surface.
  const wrappedEmitWarning = ((warning: string | Error, ...args: unknown[]) => {
    if (
      warning === 'DecompressInterceptor is experimental and subject to change' &&
      args[0] === 'ExperimentalWarning'
    ) {
      return;
    }
    Reflect.apply(originalEmitWarning, process, [warning, ...args]);
  }) as typeof process.emitWarning;

  process.emitWarning = wrappedEmitWarning;

  try {
    // Keep the 64 MiB response limit explicit: undici 7.30 defaults to unlimited.
    return interceptors.decompress({ skipErrorResponses: false, maxSize: 64 * 1024 * 1024 });
  } finally {
    if (process.emitWarning === wrappedEmitWarning) {
      process.emitWarning = originalEmitWarning;
    }
  }
}

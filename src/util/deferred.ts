/// <reference lib="es2024.promise" preserve="true" />

export type Deferred<T> = PromiseWithResolvers<T>;

export function createDeferred<T>() {
  return Promise.withResolvers<T>();
}

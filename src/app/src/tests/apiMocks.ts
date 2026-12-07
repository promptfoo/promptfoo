import { callApi } from '@app/utils/api';
import { type MockedFunction, vi } from 'vitest';

type MockApiRoute = {
  method?: string;
  path: string | RegExp | ((path: string, options: RequestInit | undefined) => boolean);
  repeat?: boolean;
  status?: number;
  response?: unknown;
  rejectWith?: unknown;
};

const defaultUnhandledCallApi = async (path: string, options?: RequestInit): Promise<Response> => {
  throw new Error(`Unhandled ${getRequestMethod(options)} callApi request in test: ${path}`);
};

function getRequestMethod(options: RequestInit | undefined) {
  return (options?.method ?? 'GET').toUpperCase();
}

export function getCallApiMock(): MockedFunction<typeof callApi> {
  if (!vi.isMockFunction(callApi)) {
    throw new Error(
      'callApi must be mocked with vi.fn() before using apiMocks helpers. Use vi.mock("@app/utils/api", () => ({ callApi: vi.fn() })) in the test file.',
    );
  }

  const mock = vi.mocked(callApi);
  if (!mock.getMockImplementation()) {
    mock.mockImplementation(defaultUnhandledCallApi);
  }
  return mock;
}

export function resetCallApiMock() {
  return getCallApiMock().mockReset().mockImplementation(defaultUnhandledCallApi);
}

function matchesRoute(route: MockApiRoute, path: string, options: RequestInit | undefined) {
  if (getRequestMethod(route) !== getRequestMethod(options)) {
    return false;
  }

  if (typeof route.path === 'string') {
    return route.path === path;
  }

  if (route.path instanceof RegExp) {
    const safeMatcher = new RegExp(route.path.source, route.path.flags.replace(/[gy]/g, ''));
    return safeMatcher.test(path);
  }

  return route.path(path, options);
}

function describeRoute(route: MockApiRoute) {
  const path = typeof route.path === 'function' ? 'custom matcher' : route.path;
  return `${getRequestMethod(route)} ${path}`;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function delayedJsonResponse(value: Promise<unknown>, status?: number) {
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(await value)));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'Content-Type': 'application/json' } });
}

export function mockCallApiRoutes(routes: MockApiRoute[]) {
  const remaining = routes.map((route) => ({ ...route }));
  return resetCallApiMock().mockImplementation(async (path: string, options?: RequestInit) => {
    let route = remaining[0];
    if (!route) {
      return defaultUnhandledCallApi(path, options);
    }

    if (!matchesRoute(route, path, options)) {
      const next = remaining[1];
      if (!route.repeat || !next || !matchesRoute(next, path, options)) {
        throw new Error(
          `Unexpected ${getRequestMethod(options)} callApi request in test: ${path}. Expected next callApi route to match ${describeRoute(route)}.`,
        );
      }
      remaining.shift();
      route = next;
    }
    if (!route.repeat) {
      remaining.shift();
    }
    if ('rejectWith' in route) {
      throw route.rejectWith;
    }

    const body =
      typeof route.response === 'function' ? route.response(path, options) : route.response;
    if (body instanceof Promise) {
      return delayedJsonResponse(body, route.status);
    }
    const init = { status: route.status };
    return body === undefined ? new Response(null, init) : Response.json(body, init);
  });
}

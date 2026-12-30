import { vi } from 'vitest';

const restoreCallbacks: Array<() => void> = [];

export function restoreBrowserMocks() {
  while (restoreCallbacks.length > 0) {
    restoreCallbacks.pop()?.();
  }
}

export function mockBrowserProperty<T extends object, V>(
  target: T,
  property: PropertyKey,
  value: V,
) {
  const descriptor = Object.getOwnPropertyDescriptor(target, property);
  Object.defineProperty(target, property, { configurable: true, writable: true, value });
  restoreCallbacks.push(() => {
    if (descriptor) {
      Object.defineProperty(target, property, descriptor);
    } else {
      Reflect.deleteProperty(target, property);
    }
  });
  return value;
}

export function mockClipboard(overrides: Partial<Clipboard> = {}) {
  return mockBrowserProperty(navigator, 'clipboard', {
    writeText: vi.fn().mockResolvedValue(undefined),
    readText: vi.fn().mockResolvedValue(''),
    ...overrides,
  } as Clipboard);
}

export function mockDocumentExecCommand() {
  return mockBrowserProperty(document, 'execCommand', vi.fn());
}

type MatchMediaOptions = {
  matches?: boolean | ((query: string) => boolean);
};

export function mockMatchMedia(options: MatchMediaOptions = {}) {
  const { matches = false } = options;
  const getMatches = typeof matches === 'function' ? matches : () => matches;
  const matchMedia = vi.fn((query: string): MediaQueryList => {
    const target = new EventTarget();
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    return Object.assign(target, {
      matches: getMatches(query),
      media: query,
      onchange: null,
      addEventListener: vi.fn(add),
      removeEventListener: vi.fn(remove),
      addListener: vi.fn((listener: EventListener) => add('change', listener)),
      removeListener: vi.fn((listener: EventListener) => remove('change', listener)),
    });
  });

  return mockBrowserProperty(window, 'matchMedia', matchMedia);
}

export function mockIntersectionObserver() {
  class InactiveObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  mockBrowserProperty(window, 'IntersectionObserver', InactiveObserver);
}

export function mockWindowLocation(url: string) {
  const originalUrl = window.location.href;
  const state = window.history.state;
  window.history.replaceState(state, '', url);
  restoreCallbacks.push(() => window.history.replaceState(state, '', originalUrl));
}

export function mockWindowOpen() {
  return mockBrowserProperty(
    window,
    'open',
    vi.fn(() => null),
  );
}

export function createQuotaExceededSetItem(
  originalSetItem: Storage['setItem'],
  storageKey: string,
) {
  return function (this: Storage, key: string, value: string) {
    if (this === window.localStorage && key === storageKey) {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    return originalSetItem.call(this, key, value);
  };
}

export function mockLocalStorageQuotaExceeded(storageKey: string) {
  const originalSetItem = Storage.prototype.setItem;
  return vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(createQuotaExceededSetItem(originalSetItem, storageKey));
}

export function createTargetOverwriteSetItem(
  originalSetItem: Storage['setItem'],
  staleTarget: unknown,
) {
  const state = { raced: false };
  return {
    state,
    implementation: function (this: Storage, key: string, value: string) {
      const result = originalSetItem.call(this, key, value);
      if (!state.raced && this === window.localStorage && key === 'redTeamConfig') {
        state.raced = true;
        const overwrittenConfig = JSON.parse(value);
        overwrittenConfig.state.config.target = staleTarget;
        originalSetItem.call(this, key, JSON.stringify(overwrittenConfig));
      }
      return result;
    },
  };
}

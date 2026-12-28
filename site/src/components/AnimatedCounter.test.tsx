import { renderToString } from 'react-dom/server';

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AnimatedCounter from './AnimatedCounter';

let intersect: (visible: boolean) => void;
let observed: Element | undefined;
const frames = new Map<number, FrameRequestCallback>();

beforeEach(() => {
  intersect = () => {
    throw new Error('No observed counter');
  };
  let frame = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frame, callback);
    return frame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
      observe(target: Element) {
        observed = target;
        intersect = (isIntersecting) => act(() => this.callback([{ target, isIntersecting }]));
      }
      disconnect() {
        observed = undefined;
      }
    },
  );
});

afterEach(() => {
  cleanup();
  observed = undefined;
  frames.clear();
  vi.unstubAllGlobals();
});

function advance(timestamp: number) {
  const pending = [...frames.values()];
  frames.clear();
  act(() => pending.forEach((callback) => callback(timestamp)));
}

it('hydrates at zero, animates once when visible and eases through the last few hundred', () => {
  const element = <AnimatedCounter target="300,000" suffix="+" />;
  const container = document.createElement('div');
  container.innerHTML = renderToString(element);
  document.body.appendChild(container);
  expect(container).toHaveTextContent('0+');
  const onRecoverableError = vi.fn();
  render(element, { container, hydrate: true, onRecoverableError });
  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(observed).toBe(screen.getByText('0+'));
  intersect(false);
  expect(frames.size).toBe(0);

  intersect(true);
  advance(100);
  // Large counts spend the first half climbing linearly to within 333 of the target.
  advance(975);
  expect(container.textContent).toBe('149,834+');
  advance(1850);
  expect(container.textContent).toBe('299,667+');
  advance(3600);
  expect(screen.getByText('300,000+')).toBeVisible();
  intersect(false);
  intersect(true);
  expect(frames.size).toBe(0);
});

it('eases a small total toward its target without IntersectionObserver support', () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const { container } = render(<AnimatedCounter target="500" />);
  advance(100);
  advance(1850);
  expect(container.textContent).toBe('484');
  advance(5000); // first frame after a background tab resumes
  expect(screen.getByText('500')).toBeVisible();
  expect(frames.size).toBe(0);
});

it.each([false, true])('stops observation and frame work on unmount (started=%s)', (started) => {
  const { unmount } = render(<AnimatedCounter target="500" />);
  if (started) {
    intersect(true);
    advance(100);
    expect(frames.size).toBe(1);
  }
  unmount();
  expect(observed).toBeUndefined();
  intersect(true); // callback queued before disconnect
  expect(frames.size).toBe(0);
});

it('restarts from zero at the new target when interrupted mid-animation', () => {
  const { rerender } = render(<AnimatedCounter target="500" suffix="+" />);
  intersect(true);
  advance(100);
  advance(1850);
  expect(frames.size).toBe(1);
  rerender(<AnimatedCounter target="2,000" suffix="!" />);
  expect(screen.getByText('0!')).toBeVisible();
  expect(frames.size).toBe(0);
  intersect(true);
  advance(2000);
  advance(5500);
  expect(screen.getByText('2,000!')).toBeVisible();
});

it.each([false, true])(
  'ignores the old observer and respects reduced motion (%s) for the new target',
  (reduce) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: reduce && query === '(prefers-reduced-motion: reduce)',
    }));
    const { rerender } = render(<AnimatedCounter target="500" />);
    const queued = intersect;
    rerender(<AnimatedCounter target="2,000" suffix="!" />);
    queued(true);
    expect(frames.size).toBe(0);
    expect(screen.getByText('0!')).toBeVisible();
    intersect(true);
    if (!reduce) {
      advance(100);
      advance(3600);
    }
    expect(screen.getByText('2,000!')).toBeVisible();
    expect(frames.size).toBe(0);
  },
);

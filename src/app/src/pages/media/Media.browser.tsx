/// <reference types="@vitest/browser/matchers" />
/// <reference types="@vitest/browser-playwright" />

import '@app/index.css';

import { TooltipProvider } from '@app/components/ui/tooltip';
import { useTestTimers } from '@app/tests/timers';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import voiceUrl from '../../../../../examples/amazon-bedrock/models/assets/hello.wav?url';
import clipUrl from '../../../../../test/fixtures/google-media/webm-84.webm?url';
import { MediaGrid } from './components/MediaGrid';
import Media from './Media';
import { mediaItem } from './testFixtures';

import type { MediaItem } from './types';

vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent: vi.fn() }) }));

function visit(items: MediaItem[]) {
  vi.stubEnv('VITE_PUBLIC_BASENAME', location.origin);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (request) =>
    Response.json({
      success: true,
      data: String(request).includes('/library/evals')
        ? []
        : { items, total: items.length, hasMore: false },
    }),
  );
  render(
    <MemoryRouter>
      <TooltipProvider>
        <Media />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

async function touch(enabled: boolean) {
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled });
}

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await page.viewport(1280, 720);
});

const images = () =>
  Array.from({ length: 8 }, (_, i) => ({
    ...mediaItem(String(i)),
    url: '/favicon-32x32.png',
  }));

const button = (name: string) => page.getByRole('button', { name, exact: true });

function expectTouchTarget(element: Element) {
  const rect = element.getBoundingClientRect();
  expect(rect.width).toBeGreaterThanOrEqual(44);
  expect(rect.height).toBeGreaterThanOrEqual(44);
  expect(rect.left).toBeGreaterThanOrEqual(0);
  expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
}

async function replayPreview() {
  const audio = document.querySelector('audio')!;
  // Vitest ticks fake timers during Playwright actions. Send clicks in this
  // frame so the fade clock only advances at the checkpoints below.
  function click(name: string) {
    fireEvent.click(button(name).element());
  }
  async function play() {
    click('Play audio preview');
    // Vitest advances the fake fade clock by the interval on each retry.
    const readNextFrame = () => new Promise(requestAnimationFrame).then(() => audio.currentTime);
    await expect.poll(readNextFrame, { interval: 0, timeout: 5000 }).toBeGreaterThan(0);
  }
  const timers = useTestTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  try {
    await play();
    expect(audio.currentSrc).toBe(new URL(voiceUrl, location.href).href);
    const preview = button('Pause audio preview').element().parentElement!;
    expect(preview.querySelectorAll('.animate-pulse')).toHaveLength(7);
    timers.advanceBy(2500);
    click('Pause audio preview');
    expect(preview.querySelectorAll('.animate-pulse')).toHaveLength(0);
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(0);

    await play();
    const volume = audio.volume;
    timers.advanceBy(2600);
    expect(audio.paused).toBe(false);
    expect(audio.volume).toBe(volume);
    timers.advanceBy(2100);
    expect(audio.volume).toBeLessThan(volume);
    act(() => {
      timers.advanceBy(300);
    });
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(0);
  } finally {
    timers.restore();
  }
}

const clip: MediaItem = {
  ...mediaItem('scene'),
  kind: 'video',
  mimeType: 'video/webm',
  url: clipUrl,
};
const voice: MediaItem = {
  ...mediaItem('voice'),
  kind: 'audio',
  mimeType: 'audio/wav',
  url: voiceUrl,
};

async function expectImageLoaded(img: HTMLImageElement) {
  await img.decode();
  expect(img.naturalWidth).toBe(32);
  await expect.poll(() => getComputedStyle(img).opacity).toBe('1');
}

async function playVideoPreview() {
  await button('Play video preview').click();
  const video = document.querySelector('video')!;
  await expect.poll(() => video.currentTime).toBeGreaterThan(0);
  expect(video.getAttribute('src')).toBe(new URL(clipUrl, location.href).href);
  await expect.poll(() => getComputedStyle(video).opacity).toBe('1');
  expect(video.paused).toBe(false);
  await page.getByText('Tap to pause').click();
  expect(video.paused).toBe(true);
  expect(page.getByRole('dialog').query()).toBeNull();
  const thumbnail = page.getByRole('img', { name: 'Video thumbnail' });
  await expect.element(thumbnail).toBeVisible();
  await expectImageLoaded(thumbnail.element() as HTMLImageElement);
}

it('keeps named filters and media actions reachable on a narrow touch screen', async ({
  onTestFinished,
}) => {
  await page.viewport(320, 640);
  visit([
    {
      ...mediaItem('sample', { evalDescription: 'Long evaluation description for a small screen' }),
      url: '/favicon-32x32.png',
    },
    { ...clip, hash: crypto.randomUUID() },
    voice,
  ]);
  await page.getByRole('heading', { name: 'Media Library' }).hover();
  const play = button('Play audio preview');
  expect(matchMedia('(hover:hover)').matches).toBe(true);
  await expect.poll(() => getComputedStyle(play.element()).opacity).toBe('0');
  expect(getComputedStyle(play.element()).pointerEvents).toBe('none');
  await page.getByRole('listitem').last().hover();
  await expect.poll(() => getComputedStyle(play.element()).opacity).toBe('1');
  await page.getByRole('heading', { name: 'Media Library' }).hover();
  onTestFinished(() => touch(false));
  await touch(true);
  expect(matchMedia('(hover:none)').matches).toBe(true);
  await expect.poll(() => getComputedStyle(play.element()).opacity).toBe('1');
  expect(getComputedStyle(play.element()).pointerEvents).toBe('auto');
  await replayPreview();
  await expect.element(play).toBeVisible();
  expect(page.getByRole('dialog').query()).toBeNull();

  await playVideoPreview();
  const item = page.getByRole('listitem').first();
  await expect.element(item).toBeVisible();
  for (const name of ['All', 'Images', 'Videos', 'Audio', 'Other']) {
    await expect.element(page.getByRole('tab', { name })).toBeVisible();
  }
  expect(document.documentElement.scrollWidth).toBe(window.innerWidth);
  expectTouchTarget(
    item.getByRole('button', { name: /^Download Long evaluation description.*sample$/ }).element(),
  );
  const image = item.getByRole('img').element() as HTMLImageElement;
  await expectImageLoaded(image);
  await item.getByRole('img').click();
  const dialog = page.getByRole('dialog');
  await expect.element(dialog).toBeVisible();
  for (const name of ['Close', 'Download', 'Copy permalink']) {
    expectTouchTarget(dialog.getByRole('button', { name }).element());
  }
  const preview = dialog.getByRole('img').element() as HTMLImageElement;
  await expectImageLoaded(preview);
  const width = () => preview.getBoundingClientRect().width;
  expect(preview.currentSrc).toBe(image.currentSrc);
  const zoomOut = dialog.getByRole('button', { name: 'Zoom out' });
  await expect.element(zoomOut).toBeDisabled();
  const originalWidth = preview.clientWidth;
  expect(originalWidth).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(width).toBeCloseTo(1.5 * originalWidth, 0);
  await expect.element(dialog.getByText('150%')).toBeVisible();
  await dialog.getByRole('button', { name: 'Reset zoom' }).click();
  await expect.poll(width).toBeCloseTo(originalWidth, 0);
  await expect.element(zoomOut).toBeDisabled();
  await expect.element(dialog.getByText('100%')).toBeVisible();
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await dialog.getByRole('button', { name: 'Download' }).click();
  expect(download.mock.contexts).toMatchObject([
    { pathname: '/favicon-32x32.png', download: 'sample.png' },
  ]);

  await page.viewport(900, 640);
  for (const name of ['Download', 'Copy permalink']) {
    expectTouchTarget(dialog.getByRole('button', { name }).element());
  }
  await dialog.getByRole('button', { name: 'Download' }).click();
  expect(download.mock.contexts).toMatchObject([
    { pathname: '/favicon-32x32.png', download: 'sample.png' },
    { pathname: '/favicon-32x32.png', download: 'sample.png' },
  ]);
});

it('leaves arrow keys for native video and audio seeking until focus returns to the dialog controls', async () => {
  visit([clip, voice, images()[0]]);
  const opener = button('Video: scene');
  await expect.element(opener).toBeVisible();
  (opener.element() as HTMLButtonElement).focus();
  await act(() => userEvent.keyboard('{Enter}'));
  const dialog = page.getByRole('dialog');
  await expect.element(dialog).toBeVisible();
  for (const [tag, src] of [
    ['video', clipUrl],
    ['audio', voiceUrl],
  ] as const) {
    await expect
      .poll(() => dialog.element().querySelector(tag)?.readyState ?? 0, { timeout: 5000 })
      .toBeGreaterThanOrEqual(2);
    const media = dialog.element().querySelector(tag)!;
    expect(media.getAttribute('src')).toBe(new URL(src, location.href).href);
    expect(media.controls).toBe(true);
    if (tag === 'audio') {
      const bars = () => dialog.element().querySelectorAll('.animate-pulse').length;
      await media.play();
      await expect.poll(bars).toBe(12);
      media.pause();
      await expect.poll(bars).toBe(0);
    }
    expect(button('Zoom in').query()).toBeNull();
    media.pause();
    media.currentTime = 0;
    const close = button('Close').element() as HTMLButtonElement;
    close.focus();
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(media);
    await userEvent.keyboard('{ArrowRight}');
    await expect.poll(() => media.currentTime).toBeGreaterThan(0);
    expect(dialog.element().querySelector(tag)).toBe(media);
    await expect.poll(() => media.seeking).toBe(false);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.element(button('Close')).toHaveFocus();
    await act(() => userEvent.keyboard('{ArrowRight}'));
  }
  await expect.element(dialog.getByRole('img', { name: '0' })).toBeVisible();
});

it('keeps bulk actions on screen while selecting and downloading', async () => {
  await page.viewport(320, 640);
  visit(images());
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const menu = button('Download').first();
  await expect.element(menu).toBeVisible();
  const title = page.getByRole('heading', { name: 'Media Library' });
  expect(menu.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
    title.element().getBoundingClientRect().bottom,
  );
  await menu.click();
  await page.getByRole('menuitem', { name: /Select Items/ }).click();
  await button('Select All').click();
  expect(document.documentElement.scrollWidth).toBe(window.innerWidth);
  // Measure the progress controls before the download loop advances to the next file.
  fireEvent.click(button('Download (8)').element());
  const cancel = button('Cancel download').element();
  expect(cancel).toBeVisible();
  const bounds = cancel.getBoundingClientRect();
  expect(bounds.top).toBeGreaterThanOrEqual(0);
  expect(bounds.bottom).toBeLessThanOrEqual(window.innerHeight);
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(window.innerWidth);
  expect(document.documentElement.scrollWidth).toBe(window.innerWidth);
});

function grid() {
  return {
    items: images(),
    isLoading: false,
    isLoadingMore: false,
    hasMore: true,
    onLoadMore: vi.fn(),
    onItemClick: vi.fn(),
  };
}

it('loads another page only while the last row is reachable and more items are available', async () => {
  await page.viewport(320, 640);
  const props = grid();
  const { container, rerender, unmount } = render(<MediaGrid {...props} isLoading />, {
    wrapper: TooltipProvider,
  });
  container.style.height = '250px';
  container.style.overflow = 'auto';
  const scroll = (top: number) => {
    container.scrollTop = top;
    // Wait for native intersection callbacks for this layout, including negative cases.
    return new Promise<void>((resolve) => {
      const observer = new IntersectionObserver(() => {
        observer.disconnect();
        requestAnimationFrame(() => resolve());
      });
      observer.observe(container);
    });
  };
  const reachEnd = async () => {
    await scroll(0);
    await scroll(container.scrollHeight);
  };

  expect(page.getByRole('list').query()).toBeNull();
  rerender(<MediaGrid {...props} />);
  await scroll(0);
  expect(props.onLoadMore).not.toHaveBeenCalled();
  await scroll(container.scrollHeight);
  expect(props.onLoadMore).toHaveBeenCalledOnce();

  rerender(<MediaGrid {...props} isLoadingMore />);
  expect(page.getByText('Loading more...').query()).toBeTruthy();
  expect(button('Load more').query()).toBeNull();
  await reachEnd();
  rerender(<MediaGrid {...props} hasMore={false} />);
  expect(page.getByText('Loading more...').query()).toBeNull();
  await reachEnd();
  expect(props.onLoadMore).toHaveBeenCalledOnce();

  rerender(<MediaGrid {...props} />);
  await reachEnd();
  expect(props.onLoadMore).toHaveBeenCalledTimes(2);
  // The old scroll target must have no subscriber after unmount.
  const old = container.firstElementChild!;
  unmount();
  container.append(old);
  await reachEnd();
  expect(props.onLoadMore).toHaveBeenCalledTimes(2);
});

it('moves focus along the rendered grid columns and opens the chosen item', async () => {
  const props = grid();
  render(<MediaGrid {...props} />, { wrapper: TooltipProvider });
  const cards = page.getByRole('button', { name: /Image:/ }).elements() as HTMLButtonElement[];
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(cards[0]);
  for (const width of [640, 1280]) {
    await page.viewport(width, 720);
    const top = cards[0].getBoundingClientRect().top;
    const secondRow = cards.filter((card) => card.getBoundingClientRect().top > top);
    await userEvent.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(cards[1]);
    expect(cards.filter((card) => card.tabIndex === 0)).toEqual([cards[1]]);
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(secondRow[1]);
    await userEvent.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(secondRow[0]);
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(cards[0]);
  }
  await userEvent.keyboard('{End}{Enter}');
  expect(props.onItemClick).toHaveBeenCalledExactlyOnceWith(props.items[7]);
  await userEvent.keyboard('{Home} ');
  expect(props.onItemClick).toHaveBeenLastCalledWith(props.items[0]);
});

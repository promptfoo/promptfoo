import { useTestTimers } from '@app/tests/timers';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { getThumbnail, setThumbnail } from './useThumbnailCache';
import { useVideoThumbnail } from './useVideoThumbnail';

vi.mock('./useThumbnailCache', () => ({ getThumbnail: vi.fn(), setThumbnail: vi.fn() }));

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.mocked(getThumbnail).mockResolvedValue(null);
  vi.mocked(setThumbnail).mockResolvedValue();
});

const frame = 'data:image/jpeg;base64,frame';
function watchVideos() {
  const videos: HTMLVideoElement[] = [];
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag, options) => {
    const node = create(tag, options);
    if (node instanceof HTMLVideoElement) {
      videos.push(node);
    }
    return node;
  });
  return videos;
}

const flush = () => act(async () => {});
const load = (hash: string) => renderHook(() => useVideoThumbnail('/' + hash + '.mp4', hash));

it('waits for visibility and keeps the selected cached frame when an earlier read returns late', async () => {
  const videos = watchVideos();
  let finishOld!: (value: string) => void;
  const old = new Promise<string>((resolve) => {
    finishOld = resolve;
  });
  vi.mocked(getThumbnail).mockImplementation(async (hash) =>
    hash === 'old' ? old : hash === 'scene' ? frame : null,
  );
  const { result, rerender } = renderHook(
    ({ visible, url, hash }) => useVideoThumbnail(url, hash, visible),
    { initialProps: { visible: false, url: '/scene.mp4', hash: 'scene' } },
  );
  rerender({ visible: true, url: '', hash: 'scene' });
  expect(getThumbnail).not.toHaveBeenCalled();
  rerender({ visible: true, url: '/old.mp4', hash: 'old' });
  expect(getThumbnail).toHaveBeenCalledWith('old');
  rerender({ visible: true, url: '/scene.mp4', hash: 'scene' });
  await flush();
  await act(async () => {
    finishOld('stale frame');
  });
  expect(result.current).toEqual({ thumbnail: frame, isLoading: false, error: null });
  expect(videos).toHaveLength(0);
});

it.each([
  [2, 0.2],
  [12, 0.5],
])(
  'captures the sought frame of a %s-second video even if storage is full',
  async (duration, seek) => {
    const videos = watchVideos();
    vi.mocked(setThumbnail).mockRejectedValue(new Error('Storage full'));
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(duration);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(frame);
    const { result } = load('shot');
    await flush();
    const video = videos[0];
    expect(video).toHaveAttribute('src', '/shot.mp4');
    video.dispatchEvent(new Event('loadeddata'));
    expect(video.currentTime).toBe(seek);
    expect(drawImage).not.toHaveBeenCalled();
    await act(async () => {
      video.dispatchEvent(new Event('seeked'));
    });
    expect(drawImage.mock.calls[0]?.[0]).toBe(video);
    expect(result.current).toEqual({ thumbnail: frame, isLoading: false, error: null });
    expect(setThumbnail).toHaveBeenCalledWith('shot', frame);
    expect(video.getAttribute('src')).toBeFalsy();
  },
);

it('releases a generation slot on unmount and ignores the abandoned frame', async () => {
  const videos = watchVideos();
  const first = load('gone');
  load('b');
  load('c');
  const cancelled = load('cancelled');
  load('waiting');
  await flush();
  expect(videos.map((video) => video.getAttribute('src'))).toEqual([
    '/gone.mp4',
    '/b.mp4',
    '/c.mp4',
  ]);
  const abandoned = videos[0];
  cancelled.unmount();
  first.unmount();
  await flush();
  expect(abandoned.getAttribute('src')).toBeFalsy();
  expect(videos[3]).toHaveAttribute('src', '/waiting.mp4');
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  abandoned.dispatchEvent(new Event('seeked'));
  expect(context).not.toHaveBeenCalled();
  expect(setThumbnail).not.toHaveBeenCalled();
});

it.each(['load error', 'missing canvas', 'timeout'])(
  'releases the source and falls back after %s',
  async (failure) => {
    const timers = useTestTimers();
    const videos = watchVideos();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const { result } = load('bad');
    await flush();
    const video = videos[0];
    expect(result.current.isLoading).toBe(true);
    await act(async () => {
      if (failure === 'timeout') {
        timers.advanceBy(10000);
      } else {
        video.dispatchEvent(new Event(failure === 'load error' ? 'error' : 'seeked'));
      }
    });
    expect(result.current).toEqual({
      thumbnail: null,
      isLoading: false,
      error: expect.any(String),
    });
    expect(video.getAttribute('src')).toBeFalsy();
    expect(setThumbnail).not.toHaveBeenCalled();
  },
);

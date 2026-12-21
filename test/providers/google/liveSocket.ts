import { vi } from 'vitest';
import WebSocket from 'ws';
import { createDeferred } from '../../util/utils';

import type { GoogleLiveProvider } from '../../../src/providers/google/live';

export const flushAsyncEvents = () => new Promise<void>((resolve) => setImmediate(resolve));

export function outputTranscript(text: string, fields: object = {}) {
  return { serverContent: { outputTranscription: { text }, ...fields } };
}

// One connection per mock. Dispatch frames like ws, without awaiting its message handler.
export function mockLiveSocket() {
  const connected = createDeferred<void>();
  const socket = {
    readyState: WebSocket.OPEN as WebSocket['readyState'],
    onopen: null as WebSocket['onopen'],
    onmessage: null as WebSocket['onmessage'],
    onclose: null as WebSocket['onclose'],
    onerror: null as WebSocket['onerror'],
    send: vi.fn<(message: string) => void>(),
    close: vi.fn<() => void>(),
    sent: () => socket.send.mock.calls.map(([payload]) => JSON.parse(payload)),
    open: () => socket.onopen?.({ type: 'open' } as WebSocket.Event),
    async emit(...frames: object[]) {
      for (const frame of frames) {
        const data = Buffer.isBuffer(frame) ? frame : JSON.stringify(frame);
        socket.onmessage?.({ data } as WebSocket.MessageEvent);
        await flushAsyncEvents();
      }
    },
    async start(provider: GoogleLiveProvider, prompt = 'Hello') {
      const response = provider.callApi(prompt);
      await Promise.race([connected.promise, response]);
      socket.open();
      await socket.emit({ setupComplete: {} });
      return { response };
    },
    respond(...frames: object[]) {
      void connected.promise.then(async () => {
        socket.open();
        await socket.emit({ setupComplete: {} }, ...frames);
      });
    },
  };
  vi.mocked(WebSocket).mockImplementation(function () {
    connected.resolve();
    return socket as unknown as WebSocket;
  });
  return socket;
}

export const mixedUsage = {
  promptTokenCount: 1000,
  responseTokenCount: 500,
  totalTokenCount: 1500,
  promptTokensDetails: [
    { modality: 'TEXT', tokenCount: 800 },
    { modality: 'AUDIO', tokenCount: 200 },
  ],
  responseTokensDetails: [
    { modality: 'TEXT', tokenCount: 400 },
    { modality: 'AUDIO', tokenCount: 100 },
  ],
};

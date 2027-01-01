import { EventEmitter } from 'node:events';

import { vi } from 'vitest';

export const sockets: Socket[] = [];
export class Socket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = Socket.CONNECTING;
  sent: {
    type: string;
    event_id?: string;
    delegation_id?: string | null;
    content?: string;
    audio?: string;
    item?: { type: string; call_id?: string };
  }[] = [];
  headers: Headers;

  constructor(
    public url: string,
    public options: {
      headers: Record<string, string>;
      agent?: { destroy(): void; getProxyForUrl(url: string): string };
    },
  ) {
    super();
    this.headers = new Headers(options.headers);
    sockets.push(this);
  }

  send(data: string) {
    if (this.readyState !== Socket.OPEN) {
      throw new Error('send on a socket that is not open');
    }
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = 2;
  }

  terminate() {
    this.disconnect(1006, '');
  }

  disconnect(code: number, reason: string) {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }

  receive(type: string, fields: object = {}) {
    this.emit('message', Buffer.from(JSON.stringify({ type, ...fields })));
  }

  events(type: string) {
    return this.sent.filter((event) => event.type === type);
  }
}

export async function connect(socket?: Socket) {
  await vi.advanceTimersByTimeAsync(0);
  const ws = socket ?? sockets.at(-1)!;
  if (ws.readyState === Socket.CONNECTING) {
    ws.readyState = Socket.OPEN;
    ws.emit('open');
    await vi.advanceTimersByTimeAsync(0);
  }
  return ws;
}

export async function acknowledge(ws: Socket, id = 'user-1') {
  ws.receive('conversation.item.added', { item: { role: 'user', id } });
  await vi.advanceTimersByTimeAsync(0);
}

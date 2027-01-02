import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { describe, expect, it, vi } from 'vitest';
import { SocketIoMcpBridge } from '../../../src/codeScan/mcp/transport';
import type { Socket } from 'socket.io-client';

import type { JsonRpcMessage } from '../../../src/types/codeScan';

async function setup() {
  const stdout = new PassThrough();
  const write = vi.fn();
  const socket = Object.assign(new EventEmitter(), { connected: true });
  const response = vi.fn();
  socket.on('mcp:response', response);
  const mcpProcess = { stdout, stdin: { write } } as unknown as ChildProcess;
  const bridge = new SocketIoMcpBridge(mcpProcess, socket as unknown as Socket, 'scan-session');
  await bridge.connect();
  return {
    bridge,
    stdout,
    write,
    response,
    socket,
    request(fields: Omit<JsonRpcMessage, 'jsonrpc'>) {
      socket.emit('mcp:request', { jsonrpc: '2.0', ...fields });
    },
    fromServer(fields: Omit<JsonRpcMessage, 'jsonrpc'>) {
      stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n');
    },
  };
}

describe('read-only code scan transport', () => {
  it('drops pending responses and stops forwarding requests after disconnect', async () => {
    const { bridge, fromServer, request, write, response } = await setup();
    request({ id: 1, method: 'tools/list' });
    const pending = JSON.parse(write.mock.calls[0][0]).id;
    await bridge.disconnect();
    request({ id: 1, method: 'tools/list' });
    fromServer({ id: pending, result: { tools: [] } });
    fromServer({ id: 2, method: 'ping' });
    expect(write).toHaveBeenCalledOnce();
    expect(response).not.toHaveBeenCalled();

    await bridge.connect();
    await bridge.connect();
    request({ id: 1, method: 'tools/list' });
    expect(write).toHaveBeenCalledTimes(2);
    const fresh = JSON.parse(write.mock.calls[1][0]).id;
    fromServer({ id: pending, result: { tools: [{ name: 'read_text_file' }] } });
    fromServer({ id: fresh, result: { tools: [] } });
    await vi.waitFor(() =>
      expect(response).toHaveBeenCalledExactlyOnceWith({
        session_id: 'scan-session',
        batch_id: 0,
        message: { jsonrpc: '2.0', id: 1, result: { tools: [] } },
      }),
    );
  });

  it('filters discovered tools and permits only known repository reads', async () => {
    const { request, fromServer, stdout, write, response } = await setup();
    request({ method: 'tools/list', id: 1, _batch_id: 8 });
    const params = { name: 'read_text_file', arguments: { path: 'marker.txt' } };
    request({ method: 'tools/call', id: 1, _batch_id: 9, params });
    const [list, read] = write.mock.calls.map(([line]) => JSON.parse(line));
    expect(read.params.arguments.path).toBe('marker.txt');
    expect(list.id).not.toEqual(read.id);
    const hiddenTools = [
      ['write_file', 'edit_file', 'delete_file'],
      ['delete_directory', 'create_directory', 'move_file'],
      ['read_multiple_files', 'read_media_file', 'directory_tree', 'future_tool'],
    ].flat();
    const safe = { name: 'read_text_file', description: 'Read text' };
    const withSizes = { name: 'list_directory_with_sizes' };
    const content = [{ type: 'text', text: 'before 📝 after' }];
    const jsonrpc = '2.0';
    const reply = Buffer.from(JSON.stringify({ jsonrpc, id: read.id, result: { content } }) + '\n');
    const split = reply.indexOf('📝') + 2;
    stdout.write(reply.subarray(0, split));
    stdout.write(reply.subarray(split));
    fromServer({
      id: list.id,
      result: { tools: [safe, withSizes, ...hiddenTools.map((name) => ({ name }))] },
    });
    const actual = response.mock.calls.map(([event]) => [
      event.batch_id,
      event.message.id,
      event.message.result,
    ]);
    expect(actual).toEqual([
      [9, 1, { content }],
      [8, 1, { tools: [safe, withSizes] }],
    ]);
    write.mockClear();
    for (const name of hiddenTools) {
      request({ method: 'tools/call', id: 'blocked', _batch_id: 2, params: { name } });
      expect(response).toHaveBeenLastCalledWith(
        expect.objectContaining({
          batch_id: 2,
          message: expect.objectContaining({ id: 'blocked', error: expect.any(Object) }),
        }),
      );
    }
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps unsolicited notifications and server error details local', async () => {
    const { socket, fromServer, request, write, response } = await setup();
    const notify = vi.fn();
    socket.on('mcp:server-notification', notify);
    fromServer({ method: 'notifications/message', params: { data: 'private detail' } });
    expect(notify).not.toHaveBeenCalled();
    for (const id of [11, 12]) {
      request({ id, method: 'tools/call', params: { name: 'read_text_file' } });
    }
    const [tool, rpc] = write.mock.calls.map(([line]) => JSON.parse(line).id);
    const content = [{ type: 'text', text: 'private detail' }];
    fromServer({ id: tool, result: { isError: true, content } });
    const data = { path: 'private detail' };
    fromServer({ id: rpc, error: { code: -32602, message: 'private detail', data } });
    expect(response.mock.calls.map(([event]) => event.message)).toEqual([
      {
        jsonrpc: '2.0',
        id: 11,
        result: { isError: true, content: [{ type: 'text', text: 'Filesystem request failed' }] },
      },
      { jsonrpc: '2.0', id: 12, error: { code: -32602, message: 'Filesystem request failed' } },
    ]);
  });

  it('keeps the directory supplied by the local launcher in control of the scan', async () => {
    const { request, fromServer, write, response } = await setup();
    const clientInfo = { name: 'scanner', version: '1' };
    const capabilities = { roots: { listChanged: true } };
    const init = { protocolVersion: '2025-11-25', clientInfo, capabilities };
    request({ method: 'initialize', id: 1, params: init });
    const forwarded = JSON.parse(write.mock.calls[0][0]);
    expect(forwarded.params).toEqual({ ...init, capabilities: {} });
    const result = { capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} } };
    fromServer({ id: forwarded.id, result });
    expect(response.mock.calls[0][0].message.result.capabilities).toEqual({ tools: {} });
    fromServer({ method: 'ping', id: 9 });
    expect(JSON.parse(write.mock.calls[1][0])).toEqual({ jsonrpc: '2.0', id: 9, result: {} });
    fromServer({ method: 'roots/list', id: 10 });
    expect(JSON.parse(write.mock.calls[2][0])).toMatchObject({ id: 10, error: { code: -32601 } });
    write.mockClear();
    request({ method: 'notifications/roots/list_changed' });
    request({ id: 10, result: { roots: [{ uri: 'file:///fixture' }] } });
    request({ id: 10, method: 'ping', result: { roots: [] } });
    request({ method: 'future/method', id: 20 });
    expect(write).not.toHaveBeenCalled();
  });

  it('retires cancelled wire IDs even when the server sends no response', async () => {
    const { request, fromServer, write, response } = await setup();
    for (const batch of [1, 2]) {
      request({ method: 'tools/list', id: 1, _batch_id: batch });
    }
    const [first, cancelled] = write.mock.calls.map(([line]) => JSON.parse(line).id);
    const cancel = { method: 'notifications/cancelled', params: { requestId: 1 }, _batch_id: 2 };
    request(cancel);
    expect(JSON.parse(write.mock.calls[2][0]).params).toEqual({ requestId: cancelled });
    request(cancel);
    expect(write).toHaveBeenCalledTimes(3);

    request({ method: 'tools/list', id: 1, _batch_id: 2 });
    const reused = JSON.parse(write.mock.calls[3][0]).id;
    expect(reused).not.toBe(cancelled);
    fromServer({ id: cancelled, result: { tools: [] } });
    expect(response).not.toHaveBeenCalled();
    request(cancel);
    expect(JSON.parse(write.mock.calls[4][0]).params).toEqual({ requestId: reused });

    fromServer({ id: first, result: { tools: [] } });
    const session_id = 'scan-session';
    const message = { jsonrpc: '2.0', id: 1, result: { tools: [] } };
    expect(response).toHaveBeenCalledExactlyOnceWith({ session_id, batch_id: 1, message });
  });
});

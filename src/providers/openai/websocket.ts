import { ProxyAgent } from 'proxy-agent';
import WebSocket from 'ws';
import { getProviderProxyForUrl } from '../proxy';

/** A WebSocket upgrade uses the proxy and bypass rules for its HTTP(S) origin. */
export function createOpenAiWebSocket(url: string, options: WebSocket.ClientOptions): WebSocket {
  const proxyUrl = getProviderProxyForUrl(url.replace(/^ws/, 'http'));
  if (!proxyUrl) {
    return new WebSocket(url, options);
  }

  const agent = new ProxyAgent({ getProxyForUrl: () => proxyUrl });
  try {
    const socket = new WebSocket(url, { ...options, agent });
    socket.once('close', () => agent.destroy());
    return socket;
  } catch (error) {
    agent.destroy();
    throw error;
  }
}

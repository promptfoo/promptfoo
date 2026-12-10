import path from 'node:path';

import cliState from '../../cliState';
import { providerRegistry } from '../providerRegistry';
import { waitForPromiseWithAbort } from '../shared';
import { MCPClient } from './client';

import type { MCPConfig } from './types';

type SessionState =
  | { phase: 'idle' }
  | { phase: 'connecting'; client: MCPClient; pending: Promise<void> }
  | { phase: 'ready'; client: MCPClient }
  | { phase: 'closing'; pending: Promise<void> };

/** A stable resource owner whose connection can be recreated after evaluation cleanup. */
export class McpClientSession {
  readonly #basePath = path.resolve(cliState.basePath || '.');
  private state: SessionState = { phase: 'idle' };
  private readonly resource = { shutdown: () => this.cleanup() };

  constructor(private readonly config: MCPConfig) {
    this.start();
  }

  get client(): MCPClient | null {
    return 'client' in this.state ? this.state.client : null;
  }

  private start() {
    const client = new MCPClient(this.config);
    providerRegistry.register(this.resource);
    // Reconnection can run outside the loader's scope or under another evaluation's config.
    const pending = cliState.withBasePath(this.#basePath, () => client.initialize());
    // Eager failures are observed here and still returned to the first caller.
    void pending.catch(() => undefined);
    const connecting = { phase: 'connecting', client, pending } as const;
    this.state = connecting;
    return connecting;
  }

  async initialize(signal?: AbortSignal): Promise<MCPClient> {
    await providerRegistry.useResource(this.resource, signal);
    providerRegistry.throwIfResourceUseAborted(signal);
    while (this.state.phase === 'closing') {
      await waitForPromiseWithAbort(this.state.pending, signal);
      providerRegistry.throwIfResourceUseAborted(signal);
    }
    if (this.state.phase === 'ready') {
      return this.state.client;
    }
    const { client, pending } = this.state.phase === 'idle' ? this.start() : this.state;
    try {
      await waitForPromiseWithAbort(pending, signal);
    } catch (error) {
      // A failed connection should be retryable, but one cancelled waiter must not
      // close startup still used by another call. Evaluation ownership handles that case.
      if (!signal?.aborted && this.client === client) {
        await this.cleanup();
      }
      throw error;
    }
    // The handshake succeeded. Cancellation in the caller's registry scope
    // must leave the connection available to the other waiters.
    providerRegistry.throwIfResourceUseAborted(signal);
    if (this.client !== client) {
      throw new Error('MCP initialization interrupted by cleanup');
    }
    this.state = { phase: 'ready', client };
    return client;
  }

  cleanup(): Promise<void> {
    if (this.state.phase === 'closing') {
      return this.state.pending;
    }
    const client = this.client;
    const pending = Promise.resolve()
      .then(() => client?.cleanup())
      .finally(() => {
        providerRegistry.unregister(this.resource);
        this.state = { phase: 'idle' };
      });
    this.state = { phase: 'closing', pending };
    return pending;
  }
}

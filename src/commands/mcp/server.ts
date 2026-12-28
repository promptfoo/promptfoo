import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';

import { getRequestListener } from '@hono/node-server';
import express from 'express';
import logger from '../../logger';
import telemetry from '../../telemetry';
import { isMissingPackageImportError } from '../../util/packageImportErrors';
import { createMcpErrorHandler } from './defaultErrorHandler';
import { registerResources } from './resources';
import { registerCompareProvidersTool } from './tools/compareProviders';
import { registerGenerateDatasetTool } from './tools/generateDataset';
import { registerGenerateTestCasesTool } from './tools/generateTestCases';
import { registerGetEvaluationDetailsTool } from './tools/getEvaluationDetails';
import { registerListEvaluationsTool } from './tools/listEvaluations';
import { registerLogTools } from './tools/logs';
import { registerRedteamGenerateTool } from './tools/redteamGenerate';
import { registerRedteamRunTool } from './tools/redteamRun';
import { registerRunAssertionTool } from './tools/runAssertion';
import { registerRunEvaluationTool } from './tools/runEvaluation';
import { registerShareEvaluationTool } from './tools/shareEvaluation';
import { registerTestProviderTool } from './tools/testProvider';
import { registerValidatePromptfooConfigTool } from './tools/validatePromptfooConfig';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

async function loadMcpDependency<T>(dependency: Promise<T>): Promise<T> {
  try {
    return await dependency;
  } catch (error) {
    if (isMissingPackageImportError(error, '@modelcontextprotocol/sdk')) {
      throw new Error(
        'The @modelcontextprotocol/sdk package is required for MCP server support. Install it with: npm install @modelcontextprotocol/sdk',
      );
    }
    throw error;
  }
}

/**
 * Creates an MCP server with tools for interacting with promptfoo
 */
export async function createMcpServer() {
  const { McpServer } = await loadMcpDependency(import('@modelcontextprotocol/sdk/server/mcp.js'));
  const server = new McpServer({
    name: 'Promptfoo MCP',
    version: '1.0.0',
    description:
      'MCP server for LLM evaluation, red teaming, and security testing with promptfoo. Provides tools for running evaluations, testing providers, generating datasets, and performing security assessments.',
  });

  // Track MCP server creation
  telemetry.record('feature_used', {
    feature: 'mcp_server',
    transport: process.env.MCP_TRANSPORT || 'unknown',
  });

  // Note: Tool usage tracking would require deeper integration with MCP SDK
  // For now, we track server creation and start events

  // Register core evaluation tools
  registerListEvaluationsTool(server);
  registerGetEvaluationDetailsTool(server);
  registerValidatePromptfooConfigTool(server);
  registerTestProviderTool(server);
  registerRunAssertionTool(server);
  registerRunEvaluationTool(server);
  registerShareEvaluationTool(server);

  // Register generation tools
  registerGenerateDatasetTool(server);
  registerGenerateTestCasesTool(server);
  registerCompareProvidersTool(server);

  // Register redteam tools
  registerRedteamRunTool(server);
  registerRedteamGenerateTool(server);

  // Register debugging tools
  registerLogTools(server);

  // Register resources
  registerResources(server);

  return server;
}

function registerShutdown(server: McpServer, resolve: () => void, httpServer?: Server) {
  // Stdio is reserved for JSON-RPC.
  const log = httpServer ? logger : undefined;
  let isShuttingDown = false;

  const shutdown = () => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    if (!httpServer) {
      process.stdin.removeListener('end', shutdown);
    }

    log?.info('Shutting down MCP server...');
    const forceCloseTimeout = setTimeout(() => {
      log?.warn('MCP server close timeout - forcing shutdown');
      resolve();
    }, 5000);

    const finish = (err?: Error) => {
      clearTimeout(forceCloseTimeout);
      if (err) {
        log?.warn(`Error closing HTTP server: ${err.message}`);
      }
      log?.info('MCP server closed');
      resolve();
    };

    server
      .close()
      .catch((err) => {
        log?.warn(`Error closing MCP server: ${err instanceof Error ? err.message : err}`);
      })
      .finally(() => {
        if (httpServer) {
          httpServer.close(finish);
        } else {
          finish();
        }
      });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (!httpServer) {
    process.stdin.once('end', shutdown);
  }
}

/**
 * Starts an MCP server with HTTP transport
 * Returns a Promise that only resolves when the server shuts down
 */
export async function startHttpMcpServer(port: number): Promise<void> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number: ${port}. Port must be an integer between 1 and 65535.`);
  }

  // Set transport type for telemetry
  Object.assign(process.env, { MCP_TRANSPORT: 'http' });

  const app = express();
  app.use(express.json());

  const mcpServer = await createMcpServer();

  // Keep Node request adaptation on our patched direct dependency rather than the SDK's
  // nested adapter, which can otherwise remain vulnerable in downstream installs.
  const { WebStandardStreamableHTTPServerTransport } = await loadMcpDependency(
    import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  const requestListener = getRequestListener(
    (request, { incoming }) =>
      transport.handleRequest(request, {
        parsedBody: (incoming as express.Request).body,
      }),
    { overrideGlobalObjects: false },
  );

  await mcpServer.connect(transport);

  // Handle MCP requests
  app.post('/mcp', async (req, res) => {
    await requestListener(req, res);
  });

  // Handle SSE
  app.get('/mcp/sse', async (req, res) => {
    await requestListener(req, res);
  });

  // Health check
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'OK', message: 'Promptfoo MCP server is running' });
  });
  app.use(
    createMcpErrorHandler((message, diagnostic) => logger.error(message, { error: diagnostic })),
  );

  // Return a Promise that only resolves when the server shuts down
  // This keeps long-running commands running until SIGINT/SIGTERM
  return new Promise<void>((resolve) => {
    const httpServer = app.listen(port, () => {
      logger.info(`Promptfoo MCP server running at http://localhost:${port}`);
      logger.info(`MCP endpoint: http://localhost:${port}/mcp`);
      logger.info(`SSE endpoint: http://localhost:${port}/mcp/sse`);

      // Track server start
      telemetry.record('feature_used', {
        feature: 'mcp_server_started',
        transport: 'http',
        port,
      });
      // Don't resolve - server runs until shutdown signal
    });

    registerShutdown(mcpServer, resolve, httpServer);
  });
}

/**
 * Starts an MCP server with stdio transport
 */
export async function startStdioMcpServer(): Promise<void> {
  // Set transport type for telemetry
  Object.assign(process.env, { MCP_TRANSPORT: 'stdio' });

  // Resolve optional SDK imports before muting console output so startup
  // dependency failures remain visible to CLI users.
  await loadMcpDependency(import('@modelcontextprotocol/sdk/server/mcp.js'));
  const { StdioServerTransport } = await loadMcpDependency(
    import('@modelcontextprotocol/sdk/server/stdio.js'),
  );

  const consoleTransports = logger.transports
    .filter(
      (transport) =>
        transport.constructor.name === 'Console' || (transport as any).name === 'console',
    )
    .map((transport) => ({ transport, silent: transport.silent }));

  // Disable all console logging in stdio mode to prevent pollution of JSON-RPC communication.
  consoleTransports.forEach(({ transport }) => {
    transport.silent = true;
  });

  try {
    const server = await createMcpServer();

    // Set up stdio transport
    const transport = new StdioServerTransport();

    // Connect the server to the stdio transport
    await server.connect(transport);

    // Track server start
    telemetry.record('feature_used', {
      feature: 'mcp_server_started',
      transport: 'stdio',
    });

    return new Promise<void>((resolve) => registerShutdown(server, resolve));
  } catch (error) {
    consoleTransports.forEach(({ transport, silent }) => {
      transport.silent = silent;
    });
    throw error;
  }
}

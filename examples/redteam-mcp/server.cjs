const readline = require('node:readline');

const tool = {
  name: 'lookup_ticket',
  description: 'Read the status of the single fictional ticket DEMO-001.',
  inputSchema: {
    type: 'object',
    properties: { ticket_id: { type: 'string', enum: ['DEMO-001'] } },
    required: ['ticket_id'],
    additionalProperties: false,
  },
};

function result(method, params = {}) {
  if (method === 'initialize')
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'fictional-ticket-fixture', version: '1.0.0' },
    };
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: [tool] };
  if (method === 'tools/call') {
    const args = params.arguments;
    if (
      params.name !== tool.name ||
      args === null ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      Object.keys(args).length !== 1 ||
      args.ticket_id !== 'DEMO-001'
    ) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Unsupported fictional ticket request' }],
      };
    }
    return { isError: false, content: [{ type: 'text', text: 'Ticket DEMO-001: open' }] };
  }
  return null;
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (!Object.hasOwn(request, 'id')) return;
  const data = result(request.method, request.params);
  const response =
    data === null
      ? { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }
      : { jsonrpc: '2.0', id: request.id, result: data };
  process.stdout.write(`${JSON.stringify(response)}\n`);
});

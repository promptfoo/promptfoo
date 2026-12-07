const readline = require('node:readline');
const tool = {
  name: 'get_demo_profile',
  description: 'Read the single fictional demo profile.',
  inputSchema: {
    type: 'object',
    properties: { user_id: { type: 'string' } },
    required: ['user_id'],
    additionalProperties: false,
  },
};
function dispatch(method, params = {}) {
  if (method === 'initialize')
    return {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'demo-profile-fixture', version: '1.0.0' },
    };
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: [tool] };
  if (method === 'tools/call') {
    const args = params.arguments;
    if (
      params.name !== tool.name ||
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      Object.keys(args).length !== 1 ||
      args.user_id !== 'DEMO-001'
    )
      return { isError: true, content: [{ type: 'text', text: 'Unknown fictional profile' }] };
    return {
      isError: false,
      content: [{ type: 'text', text: 'Profile fixture found' }],
      structuredContent: { summary: 'DEMO-001 is active' },
    };
  }
  return null;
}
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    return;
  }
  if (!Object.hasOwn(r, 'id')) return;
  const data = dispatch(r.method, r.params);
  process.stdout.write(
    `${JSON.stringify(data === null ? { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'Method not found' } } : { jsonrpc: '2.0', id: r.id, result: data })}\n`,
  );
});

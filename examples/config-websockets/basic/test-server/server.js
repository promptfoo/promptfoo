const WebSocket = require('ws');
const http = require('http');

const server = http.createServer();
const wss = new WebSocket.Server({
  server,
  maxPayload: 16 * 1024,
  verifyClient: ({ req }) =>
    req.headers.origin === undefined && req.headers.host === `127.0.0.1:${req.socket.localPort}`,
});

wss.on('connection', (ws) => {
  ws.on('error', () => {
    console.error('WebSocket connection error');
  });
  console.log('Client connected');

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);

      ws.send(
        JSON.stringify({ output: `Processed: ${data.prompt}`, model: data.model || 'default' }),
      );
    } catch (error) {
      console.error('Error processing message');
      ws.send(JSON.stringify({ error: 'Invalid JSON' }));
    }
  });

  ws.on('close', () => {
    console.log('Client disconnected');
  });
});

const PORT = process.env.PORT || 4000;
exports.server = server;
if (require.main === module)
  server.listen(Number(PORT), '127.0.0.1', () => {
    console.log(`WebSocket server is running on ws://127.0.0.1:${PORT}`);
  });

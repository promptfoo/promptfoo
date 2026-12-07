const WebSocket = require('ws');
const http = require('http');

const server = http.createServer();
const wss = new WebSocket.Server({
  server,
  maxPayload: 16 * 1024,
  verifyClient: ({ origin, req }) => !origin && req.headers.host === `127.0.0.1:${PORT}`,
});

wss.on('connection', (ws) => {
  ws.on('error', () => {
    console.error('WebSocket connection error');
  });
  console.log('Client connected');

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);

      // Simulate some processing time
      setTimeout(() => {
        const response = {
          output: `Processed: ${data.prompt} at ${new Date().toISOString()}`,
          model: data.model || 'default',
          timestamp: new Date().toISOString(),
        };

        ws.send(JSON.stringify(response));
      }, 1000);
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
server.listen(PORT, '127.0.0.1', () => {
  console.log(`WebSocket server is running on ws://127.0.0.1:${PORT}`);
});

const express = require('express');
const defaultErrorHandler = require('./defaultErrorHandler.cjs');
const { handleMessage } = require('./agent');
const path = require('path');

const app = express();

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.post('/api/chat', async (req, res) => {
  const host = `127.0.0.1:${req.socket.localPort}`;
  if (
    req.headers.host !== host ||
    (req.headers.origin && req.headers.origin !== `http://${host}`)
  ) {
    return res.sendStatus(403);
  }
  const message = req.body?.message;
  const sessionId = req.get('x-promptfoo-session');
  if (!sessionId || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'Expected a session header and a message' });
  }

  try {
    const response = await handleMessage(sessionId, message);
    res.json({ message: response });
  } catch {
    res.status(500).json({ error: 'An error occurred while processing your message' });
  }
});

app.use(defaultErrorHandler);

if (require.main === module) {
  const port = process.env.PORT || 3090;
  app.listen(port, '127.0.0.1', (error) => {
    if (error) throw error;
    console.log(`Medical agent API is running on 127.0.0.1:${port}`);
  });
}

module.exports = app;

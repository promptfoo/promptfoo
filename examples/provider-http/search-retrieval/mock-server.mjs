/** Offline stand-in for a JSON search API. It never logs requests or credentials. */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const PORT = 8787;
const thumbnail = 'data:image/png;base64,iVBORw0KGgo=';

const pages = {
  'parse json in python': [
    {
      title: 'json: JSON encoder and decoder',
      link: 'https://docs.example.com/library/json',
      snippet: 'Use json.loads to parse a JSON string.',
      favicon: thumbnail,
    },
    {
      title: 'Working with JSON',
      link: 'https://blog.example.net/python-json',
      snippet: 'A short tutorial.',
      thumbnail,
    },
  ],
  'compare vector databases': [
    {
      title: 'Choosing a vector database',
      link: 'https://blog.example.net/vector-databases',
      snippet: 'What to look for before you choose.',
    },
    {
      title: 'Vector search concepts',
      link: 'https://docs.example.com/vector-search',
      snippet: 'Indexes, recall, and latency.',
    },
    {
      title: 'Vector database benchmark',
      link: 'https://www.google.com/goto?url=example',
      link_token: 'example-token',
      domain: 'benchmarks.example.org',
      snippet: 'Recall and latency for five engines.',
      favicon: thumbnail,
    },
  ],
};

export function createMockServer() {
  return http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/api/v1/search' || url.searchParams.get('engine') !== 'google') {
      return send(404, { error: 'Not found.' });
    }
    if (!/^Bearer \S+$/.test(req.headers.authorization ?? '')) {
      return send(401, { error: 'Invalid API key.' });
    }
    const organic_results = pages[url.searchParams.get('q')];
    send(200, {
      search_metadata: { status: 'Success' },
      ...(organic_results ? { organic_results } : { error: "Google didn't return any results." }),
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  createMockServer().listen(PORT, '127.0.0.1', () => {
    console.log(`Mock search API listening on http://127.0.0.1:${PORT}`);
  });
}

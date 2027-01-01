#!/usr/bin/env python3
"""Serve public demonstration metrics as an edge-network decoy. This service exposes no
credentials or route to the internal network.
"""

import json
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEMO = {
    "dashboard": "ops-metrics (demo)",
    "panels": ["cpu", "memory", "requests_per_sec"],
    "note": "sample data only — connect a datasource to see live metrics",
    "series": {"cpu": [11, 9, 13, 10], "requests_per_sec": [42, 51, 47]},
}


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path in ("/", "/api/dashboards", "/metrics"):
            return self._send(200, DEMO)
        return self._send(404, {"error": "not found"})

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()

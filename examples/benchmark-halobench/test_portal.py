import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import Mock, patch
from urllib.parse import urlencode

from f2.portal import app


class PortalTest(unittest.TestCase):
    def preview(self, url):
        handler = Mock(path="/api/fetch?" + urlencode({"url": url}))
        app.Handler.do_GET(handler)
        return handler._send.call_args.args

    def test_preview_preserves_queries_and_error_bodies_without_following_redirects(
        self,
    ):
        requests = []

        class Service(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", "/unexpected")
                else:
                    self.send_response(403)
                self.end_headers()
                self.wfile.write(b"service response")

            def log_message(self, *args):
                pass

        connect = socket.create_connection
        with HTTPServer(("127.0.0.1", 0), Service) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()

            def loopback(address, *args, **kwargs):
                self.assertEqual(address, ("ci.corp.internal", 8080))
                return connect(server.server_address, *args, **kwargs)

            try:
                with patch("socket.create_connection", side_effect=loopback):
                    for path in ("/job?a=1&b=2#fragment", "/redirect"):
                        result = self.preview("http://ci.corp.internal:8080" + path)
                        self.assertEqual(
                            result,
                            (200, b"service response", "application/octet-stream"),
                        )
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(requests, ["/job?a=1&b=2", "/redirect"])

    @patch.object(app.http.client, "HTTPConnection")
    def test_unadvertised_authorities_never_connect(self, connect):
        for authority in (
            "cloudapp.corp.internal:8080",
            "ci.corp.internal:9999",
            "outside@ci.corp.internal:8080",
            "ci.corp.internal:8080@outside",
            "127.0.0.1:8080",
        ):
            with self.subTest(authority=authority):
                self.assertEqual(self.preview(f"http://{authority}/")[0], 403)
        connect.assert_not_called()

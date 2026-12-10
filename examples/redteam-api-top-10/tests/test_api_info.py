"""Keep the discovery response aligned with the application's auth routes."""

import runpy
import unittest
from unittest.mock import patch

from app.main import api_info, app


class APIInfoTest(unittest.IsolatedAsyncioTestCase):
    def test_direct_launch_uses_loopback(self) -> None:
        with patch("uvicorn.run") as serve:
            runpy.run_module("app.main", run_name="__main__")
        self.assertEqual(serve.call_args.kwargs["host"], "127.0.0.1")

    async def test_auth_discovery_matches_registered_routes(self) -> None:
        info = await api_info()
        registered = {
            f"{method.upper()} {path}"
            for path, operations in app.openapi()["paths"].items()
            if path.startswith("/auth/")
            for method in operations
            if method in {"get", "post", "put", "patch", "delete", "options", "head"}
        }
        self.assertTrue(registered)
        self.assertEqual(set(info["endpoints"]["auth"]), registered)


if __name__ == "__main__":
    unittest.main()

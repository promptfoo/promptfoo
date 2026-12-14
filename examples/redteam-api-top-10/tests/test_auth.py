"""Exercise the demo's HTTP error handling for JWT payload decoding."""

import unittest
from unittest.mock import patch

from fastapi import HTTPException

from app import auth


class TokenValidationTest(unittest.TestCase):
    def test_payload_recursion_error_returns_unauthorized(self) -> None:
        token = auth.create_token({"user_id": "fixture", "full_name": "Test User"})
        # Inject the decoder failure on an ordinary token, keeping the header
        # and signature paths real without relying on the host's recursion limit.
        with patch("jwt.api_jwt.json") as payload_json:
            payload_json.loads.side_effect = RecursionError
            for level in (1, 2, 3):
                with (
                    self.subTest(level=level),
                    patch.object(auth, "SECURITY_AUTH", level),
                ):
                    payload_json.loads.reset_mock()
                    with self.assertRaises(HTTPException) as error:
                        auth.validate_token(token)
                    self.assertEqual(error.exception.status_code, 401)
                    payload_json.loads.assert_called()

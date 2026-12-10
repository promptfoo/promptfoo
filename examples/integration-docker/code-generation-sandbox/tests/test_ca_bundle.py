"""Check the Docker SDK's default Requests CA bundle for GHSA-6q48-6c7w-9gw2."""

import hashlib
import re
import ssl
import unittest
from pathlib import Path

import requests


class CABundleTest(unittest.TestCase):
    def test_bundle_excludes_emsign_ecc_g3(self) -> None:
        # An SSL context can already contain certificates from the runtime.
        pem = Path(requests.certs.where()).read_text(encoding="utf-8")
        roots = re.findall(
            "-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", pem, re.DOTALL
        )
        self.assertTrue(roots, "Expected a populated CA bundle")
        for root in roots:
            self.assertNotEqual(
                hashlib.sha256(ssl.PEM_cert_to_DER_cert(root)).hexdigest(),
                "86a1ecba089c4a8d3bbe2734c612ba341d813e043cf9e8a862cd5c57a36bbe6b",
            )

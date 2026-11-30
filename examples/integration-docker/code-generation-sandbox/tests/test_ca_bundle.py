"""Check the default CA bundle used by the Docker SDK's Requests transport."""

import hashlib
import ssl
import unittest

import requests


class CABundleTest(unittest.TestCase):
    def test_emsign_ecc_g3_is_not_trusted(self) -> None:
        context = ssl.create_default_context(cafile=requests.certs.where())
        roots = context.get_ca_certs(binary_form=True)
        self.assertTrue(roots, "Expected a populated CA bundle")
        # emSign ECC Root CA - G3, removed in response to GHSA-6q48-6c7w-9gw2.
        self.assertNotIn(
            "86a1ecba089c4a8d3bbe2734c612ba341d813e043cf9e8a862cd5c57a36bbe6b",
            (hashlib.sha256(root).hexdigest() for root in roots),
        )

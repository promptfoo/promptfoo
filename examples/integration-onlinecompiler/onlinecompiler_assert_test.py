"""Unit tests for onlinecompiler_assert.py, with the API replaced.

Run: python -m unittest onlinecompiler_assert_test.py
"""

import io
import json
import os
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.message import Message
from email.utils import format_datetime
from unittest import mock

import onlinecompiler_assert as oc

TESTS = [
    {"input": "1 2", "expected_output": "3"},
    {"input": "5 5", "expected_output": "10"},
]
CONTEXT = {"vars": {"compiler": "python-3.14", "tests": json.dumps(TESTS)}}
ANSWER = (
    "Here it is:\n```python\na, b = map(int, input().split())\nprint(a + b)\n```\nDone."
)


class Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def answer(body):
    return Response(json.dumps(body).encode())


def refused(code, retry_after=None, body=b'{"error": "Too many requests."}'):
    headers = Message()
    if retry_after is not None:
        headers["Retry-After"] = retry_after
    return urllib.error.HTTPError(
        oc.API_URL, code, "refused", headers, io.BytesIO(body)
    )


@mock.patch.dict(os.environ, {"ONLINECOMPILER_API_KEY": "test-key"})
class GetAssertTests(unittest.TestCase):
    def test_takes_the_first_code_block_or_the_whole_reply(self):
        self.assertEqual(
            oc.program(ANSWER), "a, b = map(int, input().split())\nprint(a + b)\n"
        )
        self.assertEqual(oc.program("print(1)"), "print(1)")

    def test_sends_the_program_and_the_tests(self):
        with mock.patch(
            "urllib.request.urlopen",
            return_value=answer({"verdict": "accepted", "score": 100}),
        ) as call:
            oc.get_assert(ANSWER, CONTEXT)
        request = call.call_args.args[0]
        self.assertEqual(request.full_url, f"{oc.API_URL}/api/run-tests/")
        self.assertEqual(request.get_header("Authorization"), "test-key")
        redirected = urllib.request.HTTPRedirectHandler().redirect_request(
            request, None, 302, "Found", {}, "https://elsewhere.example/"
        )
        self.assertIsNone(redirected.get_header("Authorization"))
        sent = json.loads(request.data)
        self.assertEqual(
            (sent["compiler"], sent["tests"], sent["scoring"]),
            ("python-3.14", TESTS, "percent"),
        )
        self.assertEqual(sent["code"], oc.program(ANSWER))

    def test_every_test_passed_is_a_pass(self):
        reply = {
            "verdict": "accepted",
            "score": 100,
            "summary": "2 of 2 sample tests passed.",
        }
        with mock.patch("urllib.request.urlopen", return_value=answer(reply)):
            self.assertEqual(
                oc.get_assert(ANSWER, CONTEXT),
                {"pass": True, "score": 1.0, "reason": "2 of 2 sample tests passed."},
            )

    def test_a_failed_test_is_a_fail_with_the_share_passed(self):
        reply = {
            "verdict": "wrong_answer",
            "score": 50,
            "summary": "1 of 2 sample tests passed. Sample 2 expected 10 but the program printed 9.",
        }
        with mock.patch("urllib.request.urlopen", return_value=answer(reply)):
            result = oc.get_assert(ANSWER, CONTEXT)
        self.assertEqual((result["pass"], result["score"]), (False, 0.5))
        self.assertIn("Sample 2 expected 10", result["reason"])

    def test_waits_out_a_refusal_with_retry_after(self):
        # 429: a limit that clears by itself; 503: the service briefly busy.
        for code in (429, 503):
            with self.subTest(code=code):
                replies = [
                    refused(code, "1"),
                    answer({"verdict": "accepted", "score": 100}),
                ]
                with (
                    mock.patch("urllib.request.urlopen", side_effect=replies),
                    mock.patch("time.sleep") as sleep,
                ):
                    self.assertTrue(oc.get_assert(ANSWER, CONTEXT)["pass"])
                sleep.assert_called_once_with(1.0)

    def test_retry_after_may_be_a_date(self):
        # Retry-After is either seconds or an HTTP date (RFC 9110).
        now = 1_800_000_000
        replies = [
            refused(
                503,
                format_datetime(
                    datetime.fromtimestamp(now + 2, timezone.utc), usegmt=True
                ),
            ),
            answer({"verdict": "accepted", "score": 100}),
        ]
        with (
            mock.patch("urllib.request.urlopen", side_effect=replies),
            mock.patch("time.time", return_value=now),
            mock.patch("time.sleep") as sleep,
        ):
            self.assertTrue(oc.get_assert(ANSWER, CONTEXT)["pass"])
        sleep.assert_called_once_with(2.0)

    @unittest.skipUnless(hasattr(time, "tzset"), "needs time.tzset")
    def test_a_retry_after_date_without_a_zone_is_gmt(self):
        # The legacy asctime form carries no zone, and HTTP dates are always GMT,
        # whatever the zone of the machine running the evaluation.
        now = 1_800_000_000
        when = datetime.fromtimestamp(now + 2, timezone.utc)
        asctime = f"{when:%a %b} {when.day:>2} {when:%H:%M:%S %Y}"
        replies = [
            refused(503, asctime),
            answer({"verdict": "accepted", "score": 100}),
        ]
        self.addCleanup(time.tzset)
        with (
            mock.patch.dict(os.environ, {"TZ": "Asia/Kolkata"}),
            mock.patch("urllib.request.urlopen", side_effect=replies),
            mock.patch("time.time", return_value=now),
            mock.patch("time.sleep") as sleep,
        ):
            time.tzset()
            self.assertTrue(oc.get_assert(ANSWER, CONTEXT)["pass"])
        sleep.assert_called_once_with(2.0)

    def test_a_refusal_that_waiting_cannot_clear_is_an_error(self):
        # No Retry-After: the month's runs are spent.
        with (
            mock.patch("urllib.request.urlopen", side_effect=[refused(429)]),
            mock.patch("time.sleep") as sleep,
        ):
            with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                oc.get_assert(ANSWER, CONTEXT)
        sleep.assert_not_called()

    def test_invalid_wait_is_not_retried_and_error_body_stays_private(self):
        for delay in ("NaN", "inf", "-1", "not a date", "86400"):
            with self.subTest(delay=delay):
                with (
                    mock.patch(
                        "urllib.request.urlopen",
                        side_effect=refused(503, delay, b"private source code"),
                    ),
                    mock.patch("time.sleep") as sleep,
                ):
                    with self.assertRaisesRegex(RuntimeError, "HTTP 503") as caught:
                        oc.get_assert(ANSWER, CONTEXT)
                sleep.assert_not_called()
                self.assertNotIn("private source code", str(caught.exception))

    def test_gives_up_after_the_retries(self):
        replies = [refused(429, "1") for _ in range(oc.RETRIES + 1)]
        with (
            mock.patch("urllib.request.urlopen", side_effect=replies),
            mock.patch("time.sleep"),
        ):
            with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                oc.get_assert(ANSWER, CONTEXT)


if __name__ == "__main__":
    unittest.main()

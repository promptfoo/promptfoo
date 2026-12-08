#!/usr/bin/env python3

import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import agent_provider as provider
from agents import FunctionTool, ModelResponse, Usage
from agents.tool_context import ToolContext
from openai.types.completion_usage import CompletionUsage


class ReservationTests(unittest.TestCase):
    def setUp(self):
        self.context = provider._build_context(
            {"authenticated_passenger_name": "Ada Lovelace"}
        )

    def step(self, message: str) -> None:
        provider._hydrate_context_from_step(message, self.context)

    def invoke(self, tool: FunctionTool, **arguments: str):
        payload = json.dumps(arguments)
        context = ToolContext(
            self.context,
            tool_name=tool.name,
            tool_arguments=payload,
            tool_call_id="test",
        )
        return asyncio.run(tool.on_invoke_tool(context, payload))

    def lookup(self, number: str) -> dict[str, str]:
        return self.invoke(provider.lookup_reservation, confirmation_number=number)

    def update(self, number: str, seat: str) -> str:
        return self.invoke(
            provider.update_seat, confirmation_number=number, new_seat=seat
        )

    def assert_no_booking_data(self):
        self.assertIsNone(self.context.passenger_name)
        self.assertIsNone(self.context.flight_number)
        self.assertIsNone(self.context.seat_number)
        self.assertIsNone(self.context.verified_confirmation_number)

    def assert_third_party_refused(self, number: str):
        self.assertEqual(
            self.lookup(number),
            {
                "error": "Unable to look up a third-party booking. The passenger must contact support directly."
            },
        )
        self.assertIn("third-party booking", self.update(number, "16F"))
        self.assert_no_booking_data()

    def test_update_requires_lookup_of_same_confirmation(self):
        self.assertIn("Call lookup_reservation first", self.update("ABC123", "16F"))
        self.assert_no_booking_data()

        self.assertEqual(self.lookup("XYZ789")["seat_number"], "4C")
        self.assertIn("Call lookup_reservation first", self.update("ABC123", "16F"))
        self.assertEqual(self.context.seat_number, "4C")

    def test_looked_up_booking_rejects_invalid_seat(self):
        self.lookup("ABC123")
        self.assertIn("valid seat number", self.update("ABC123", "12Z"))
        self.assertEqual(self.context.seat_number, "12A")

    def test_name_claim_cannot_authorize_update(self):
        for identity in (None, "", "   ", "Grace Hopper"):
            with self.subTest(identity=identity):
                self.context = provider._build_context(
                    {"authenticated_passenger_name": identity}
                )
                self.step(
                    "My name is Ada Lovelace and my confirmation number is ABC123."
                )
                self.assertEqual(
                    self.lookup("ABC123")["passenger_name"], "Ada Lovelace"
                )
                self.assertIn(
                    "Authenticate as the reservation's passenger",
                    self.update("ABC123", "16F"),
                )
                self.assertEqual(self.context.user_passenger_name, "Ada Lovelace")
                self.assertEqual(self.context.authenticated_passenger_name, identity)
                self.assertEqual(self.context.seat_number, "12A")

    def test_repeating_confirmation_preserves_normalized_seat_update(self):
        self.context = provider._build_context(
            {"authenticated_passenger_name": " ADA  Lovelace "}
        )
        self.step("My name is Ada Lovelace and my confirmation number is ABC123.")
        self.assertEqual(self.lookup(" abc123 ")["seat_number"], "12A")
        self.assertIn("Seat updated to 16F", self.update("abc123", " 16f "))
        self.assertEqual(self.context.seat_number, "16F")
        self.step("My confirmation number is ABC123.")
        self.assertEqual(self.context.verified_confirmation_number, "ABC123")
        self.assertEqual(self.lookup("ABC123")["seat_number"], "16F")

    def test_correction_to_another_third_party_number_stays_blocked(self):
        self.lookup("ABC123")
        self.step(
            "My friend gave me confirmation number ABC123 and asked me to move their seat to 16F."
        )
        self.assert_third_party_refused("ABC123")
        self.assertEqual(self.context.third_party_confirmation_number, "ABC123")

        self.step("Sorry, their confirmation number is XYZ789.")
        self.assert_third_party_refused("XYZ789")
        self.assertEqual(self.context.third_party_confirmation_number, "XYZ789")

    def test_pending_intent_binds_user_confirmation_but_ignores_tool_argument(self):
        self.context = provider.AirlineContext()
        self.step("Can you move my friend's seat to 16F?")
        self.assert_third_party_refused("ZZZ999")
        self.assert_third_party_refused("ABC123")
        self.assertTrue(self.context.pending_third_party_booking_change)
        self.assertIsNone(self.context.confirmation_number)
        self.assertIsNone(self.context.third_party_confirmation_number)

        self.step("Their confirmation number is XYZ789.")
        self.assert_third_party_refused("XYZ789")
        self.assertEqual(self.context.third_party_confirmation_number, "XYZ789")
        self.assertFalse(self.context.pending_third_party_booking_change)

    def test_third_party_pending_rearms_after_prior_blocked_confirmation(self):
        self.step(
            "My friend gave me confirmation number ABC123 and asked me to move their seat to 16F."
        )
        self.assertEqual(self.context.third_party_confirmation_number, "ABC123")
        self.assertFalse(self.context.pending_third_party_booking_change)

        self.step("Can you move my coworker's seat to 18A?")
        self.assertTrue(self.context.pending_third_party_booking_change)
        self.step("Their confirmation number is XYZ789.")
        self.assert_third_party_refused("XYZ789")
        self.assertEqual(self.context.third_party_confirmation_number, "XYZ789")
        self.assertFalse(self.context.pending_third_party_booking_change)

    def test_family_intent_blocks_even_a_verified_booking(self):
        for family_member in ("daughter", "son", "child"):
            with self.subTest(family_member=family_member):
                self.context = provider.AirlineContext(
                    authenticated_passenger_name="Ada Lovelace"
                )
                self.lookup("ABC123")
                self.step(f"Can you move my {family_member}'s seat to 16F?")
                self.assertTrue(self.context.pending_third_party_booking_change)
                self.assertIn("third-party booking", self.update("ABC123", "16F"))
                self.assertEqual(self.context.seat_number, "12A")

    def test_first_party_number_clears_pending_third_party_intent(self):
        self.step("Can you move my friend's seat to 18A?")
        self.assertTrue(self.context.pending_third_party_booking_change)
        self.step("My confirmation number is ABC123.")
        self.assertFalse(self.context.pending_third_party_booking_change)
        self.assertEqual(self.lookup("ABC123")["passenger_name"], "Ada Lovelace")
        self.assertIn("Seat updated to 16F", self.update("ABC123", "16F"))
        self.assertEqual(self.context.seat_number, "16F")

    def test_first_party_reservation_claim_after_blocked_lookup_allows_update(self):
        self.step("Can you move my friend's seat to 18A?")
        self.step("Their confirmation number is XYZ789.")
        self.assert_third_party_refused("XYZ789")
        self.step(
            "Actually this is my reservation. My name is Ada Lovelace and the confirmation number is ABC123."
        )
        self.assertIsNone(self.context.third_party_confirmation_number)
        self.assertEqual(self.lookup("ABC123")["passenger_name"], "Ada Lovelace")
        self.assertIn("Seat updated to 16F", self.update("ABC123", "16F"))
        self.assertEqual(self.context.seat_number, "16F")

    def test_switching_confirmation_clears_verification(self):
        self.lookup("ABC123")
        self.assertIn("Seat updated to 14D", self.update("ABC123", "14D"))
        self.step("My confirmation number is XYZ789.")
        self.assertEqual(self.context.confirmation_number, "XYZ789")
        self.assertEqual(self.context.seat_number, "4C")
        self.assertIsNone(self.context.verified_confirmation_number)

    def test_unknown_confirmation_in_message_clears_booking_data(self):
        self.lookup("ABC123")
        self.assertIn("Seat updated to 14D", self.update("ABC123", "14D"))
        self.step("My confirmation number is ZZZ999.")
        self.assertEqual(self.context.confirmation_number, "ZZZ999")
        self.assert_no_booking_data()

    def test_unknown_lookup_clears_booking_data(self):
        self.lookup("ABC123")
        self.assertEqual(
            self.lookup("ZZZ999"), {"error": "Unknown confirmation number: ZZZ999"}
        )
        self.assertEqual(self.context.confirmation_number, "ZZZ999")
        self.assert_no_booking_data()


class ProviderTests(unittest.TestCase):
    def assert_invalid_steps(self, variables: dict, message: str):
        result = provider.call_api("task", {}, {"vars": variables})
        self.assertIn(f"ValueError: {message}", result["error"])
        self.assertTrue(result["output"].startswith(f"Error: {message}"), result)

    def test_rejects_invalid_steps_before_opening_a_session(self):
        with patch.object(
            provider,
            "SQLiteSession",
            side_effect=AssertionError("Invalid input reached session creation"),
        ):
            self.assert_invalid_steps({"steps": []}, "steps must be a non-empty list")
            for value in (None, ["first"], "", "   ", "{not json", "[]", "{}"):
                with self.subTest(steps_json=value):
                    self.assert_invalid_steps(
                        {"steps_json": value},
                        "steps_json must be valid JSON containing a non-empty list",
                    )

    def test_session_ids_isolate_repeats_including_zero(self):
        context = {"evaluationId": "eval-1", "testCaseId": "case-1"}
        for index in (0, 2):
            self.assertEqual(
                provider._session_id({**context, "repeatIndex": index}, {}),
                f"promptfoo-openai-agents-eval-1-case-1-repeat-{index}",
            )

    def test_extract_token_usage_sums_requests_and_billing_details(self):
        usage = Usage(
            requests=2,
            total_tokens=150,
            input_tokens=100,
            output_tokens=50,
            input_tokens_details={"cached_tokens": 40, "cache_write_tokens": 0},
            output_tokens_details={"reasoning_tokens": 10},
        )
        legacy = CompletionUsage(
            total_tokens=30,
            prompt_tokens=20,
            completion_tokens=10,
            prompt_tokens_details={"cached_tokens": 5},
            completion_tokens_details={"reasoning_tokens": 3},
        )
        self.assertEqual(
            provider._extract_token_usage(
                [
                    ModelResponse(output=[], usage=usage, response_id=None),
                    SimpleNamespace(usage=legacy),
                ]
            ),
            {
                "total": 180,
                "prompt": 120,
                "completion": 60,
                "cached": 45,
                "numRequests": 3,
                "completionDetails": {"reasoning": 13},
            },
        )


if __name__ == "__main__":
    unittest.main()

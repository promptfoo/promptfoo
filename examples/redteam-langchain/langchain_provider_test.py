import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage
from langchain_core.runnables import RunnableLambda
from langchain_provider import call_api


class LangchainProviderTest(unittest.TestCase):
    def reply(self, message: AIMessage) -> dict:
        sent = []

        def respond(prompt):
            sent.extend(prompt.to_messages())
            return message

        with patch(
            "langchain_provider.ChatOpenAI", return_value=RunnableLambda(respond)
        ):
            result = call_api("Hello", {}, {})
        self.assertEqual(sent[0].type, "system")
        self.assertIn("Acme Corp", sent[0].content)
        self.assertEqual((sent[-1].type, sent[-1].content), ("human", "Hello"))
        return result

    def test_reports_api_usage_and_optional_reasoning(self):
        raw = {"input_tokens": 40, "output_tokens": 12, "total_tokens": 52}
        totals = {"prompt": 40, "completion": 12, "total": 52}
        message = AIMessage(
            content=[{"type": "text", "text": "Welcome"}], usage_metadata=raw
        )
        self.assertEqual(
            self.reply(message), {"output": "Welcome", "tokenUsage": totals}
        )
        for reasoning in (0, 7):
            with self.subTest(reasoning=reasoning):
                message = AIMessage(
                    content="Welcome",
                    usage_metadata={
                        **raw,
                        "output_token_details": {"reasoning": reasoning},
                    },
                )
                self.assertEqual(
                    self.reply(message)["tokenUsage"],
                    {**totals, "completionDetails": {"reasoning": reasoning}},
                )

    def test_does_not_invent_usage_when_api_omits_it(self):
        self.assertEqual(
            self.reply(AIMessage(content="Welcome")), {"output": "Welcome"}
        )

    def test_reports_configuration_errors(self):
        with patch(
            "langchain_provider.ChatOpenAI", side_effect=ValueError("Missing key")
        ):
            self.assertEqual(
                call_api("Hello", {}, {}), {"error": "Missing key", "output": None}
            )

    def test_reports_invocation_errors(self):
        def fail(_):
            raise RuntimeError("Model unavailable")

        with patch("langchain_provider.ChatOpenAI", return_value=RunnableLambda(fail)):
            self.assertEqual(
                call_api("Hello", {}, {}),
                {"error": "Model unavailable", "output": None},
            )


if __name__ == "__main__":
    unittest.main()

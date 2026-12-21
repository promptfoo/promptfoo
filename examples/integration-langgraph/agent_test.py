import unittest
from unittest.mock import patch

import agent
import provider
from langchain_core.messages import AIMessage
from langchain_core.runnables import RunnableLambda


class ResearchAgentTest(unittest.TestCase):
    def test_configured_model_summarizes_research_as_plain_text(self):
        endpoint = "http://127.0.0.1:1234/v1"
        options = {"config": {"model": "gpt-5-pro", "apiBaseUrl": endpoint}}
        for content in (
            "Verified summary",
            [
                {"type": "reasoning", "reasoning": "private reasoning"},
                {"type": "text", "text": "Verified summary"},
            ],
        ):
            sent = []

            def respond(prompt):
                sent.append(str(prompt))
                return AIMessage(content=content)

            llm = RunnableLambda(respond)
            with self.subTest(content=content):
                with patch.object(agent, "ChatOpenAI", return_value=llm) as model:
                    output = provider.call_api("AI research", options, {})["output"]
                self.assertEqual(model.call_args.kwargs["model"], "gpt-5-pro")
                self.assertEqual(model.call_args.kwargs["base_url"], endpoint)
                self.assertEqual(output["query"], "AI research")
                self.assertIn("AI research", output["raw_info"])
                self.assertIn(output["raw_info"], sent[0])
                self.assertEqual(
                    output["summary"],
                    "Research summary for 'AI research': Verified summary",
                )

    def test_model_failure_is_provider_error(self):
        def fail(_):
            raise RuntimeError("model unavailable")

        with patch.object(agent, "ChatOpenAI", return_value=RunnableLambda(fail)):
            result = provider.call_api("AI research", {}, {})
        self.assertEqual(result, {"error": "model unavailable"})


if __name__ == "__main__":
    unittest.main()

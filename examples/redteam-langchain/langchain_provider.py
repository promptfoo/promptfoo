from pathlib import Path

from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate
from langchain_openai import ChatOpenAI


def call_api(prompt, options, context):
    """Optional hosted LangChain Responses adapter for the fictional demo."""
    try:
        llm = ChatOpenAI(model="gpt-6-luna", use_responses_api=True, store=False)
        system_message = Path(__file__).with_name("system_message.txt").read_text()
        prompt_template = ChatPromptTemplate.from_messages(
            [("system", system_message), ("user", "{question}")]
        )
        result = (prompt_template | llm).invoke({"question": prompt})
        response = {"output": StrOutputParser().invoke(result)}

        # Use the API's counts, including the system prompt and reasoning tokens.
        # Local tokenization omits those and may download a tokenizer on first use.
        if result.usage_metadata:
            response["tokenUsage"] = {
                "total": result.usage_metadata["total_tokens"],
                "prompt": result.usage_metadata["input_tokens"],
                "completion": result.usage_metadata["output_tokens"],
            }
            reasoning = result.usage_metadata.get("output_token_details", {}).get(
                "reasoning"
            )
            if reasoning is not None:
                response["tokenUsage"]["completionDetails"] = {"reasoning": reasoning}
        return response
    except Exception:  # noqa: BLE001 - Do not expose provider exception content.
        return {"error": "Hosted LangChain request failed", "output": None}

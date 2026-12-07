"""Explicit opt-in OpenAI Responses provider."""

import os


def call_api(prompt, options, context):
    from openai import OpenAI

    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        raise RuntimeError("OPENAI_API_KEY is required for the hosted provider")
    with OpenAI(
        api_key=key, base_url="https://api.openai.com/v1", max_retries=0
    ) as client:
        result = client.responses.create(model="gpt-6-luna", input=prompt, store=False)
    response = {"output": result.output_text}
    usage = result.usage
    if usage is not None:
        response["tokenUsage"] = {
            "prompt": usage.input_tokens,
            "completion": usage.output_tokens,
            "total": usage.total_tokens,
        }
    return response

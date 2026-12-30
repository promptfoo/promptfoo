from __future__ import annotations

import base64
import re
from typing import Any
from urllib.parse import urlsplit
from urllib.request import urlopen

INSTRUCTION = "Describe the image in detail."


def chat_messages(image: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {"role": "system", "content": INSTRUCTION},
        {"role": "user", "content": [image]},
    ]


def format_image_prompt(context: dict[str, Any]) -> list[dict[str, Any]]:
    """Format an image URL or inline image for the selected provider."""
    provider = context["provider"]["id"]
    url = context["vars"]["image_url"]
    parsed = urlsplit(url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
    ):
        raise ValueError("Expected an HTTP(S) image URL without credentials")
    if provider.startswith("openai:"):
        return chat_messages({"type": "image_url", "image_url": {"url": url}})
    gemini = provider.startswith("google:gemini")
    if not gemini and not re.match(
        r"anthropic:|bedrock:(?:[\w-]+\.)?anthropic\.", provider
    ):
        raise ValueError(f"Unsupported provider: {provider}")

    # Gemini and Claude accept inline bytes, with different names for the MIME type.
    with urlopen(url, timeout=30) as response:
        media_type = (
            response.headers.get("Content-Type", "").split(";")[0].strip().lower()
        )
        if not media_type.startswith("image/"):
            raise ValueError("Expected an image response")
        data = base64.b64encode(response.read()).decode("ascii")
    if gemini:
        image = {"inline_data": {"mime_type": media_type, "data": data}}
        return [{"parts": [image, {"text": INSTRUCTION}]}]
    source = {"type": "base64", "media_type": media_type, "data": data}
    return chat_messages({"type": "image", "source": source})

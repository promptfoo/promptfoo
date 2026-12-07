def get_assert(output, context):
    allowed = context.get("config", {}).get("fruitList", [])
    text = output.casefold() if isinstance(output, str) else ""
    return any(isinstance(fruit, str) and fruit.casefold() in text for fruit in allowed)

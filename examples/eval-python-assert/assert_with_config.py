def get_assert(output: str, context: dict) -> bool:
    allowed = context["config"]["fruitList"]
    return output.strip().casefold() in {fruit.casefold() for fruit in allowed}

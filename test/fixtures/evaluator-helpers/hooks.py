import base64


def beforeAll(context, metadata):
    suite = context["suite"]
    suite["tests"][0]["vars"]["value"] += " " + metadata["hookName"]
    return {"suite": suite}


def beforeEach(context, metadata):
    test = context["test"]
    test["vars"] = {"target": test["provider"], "scorer": test["assertScoringFunction"]}
    test["assert"].insert(0, {"type": "contains", "value": "x"})
    return context


def identity(hook_name, context):
    # The JSON round trip drops object identity even when the hook changes nothing.
    return context


def edit_test(hook_name, context):
    test = context["test"]
    test["provider"]["id"] = "other"
    test["options"]["provider"] = "replacement"
    del test["assertScoringFunction"]
    return context


def reorder_tests(hook_name, context):
    tests = context["suite"]["tests"]
    tests[1]["provider"]["id"] = tests[0]["provider"]["id"]
    tests.reverse()
    return context


def get_var(name, prompt, variables):
    if variables.get("describe"):
        encoded = base64.b64encode(prompt.encode()).decode()
        return {"output": f" {name}/{encoded}/{variables['message']} "}
    return variables["result"]


def reverse_rows(hook_name, context):
    if hook_name == "beforeAll":
        rows = context["suite"]["tests"]
        rows.reverse()
        rows[0]["vars"]["doc"] = rows[0]["vars"]["payload"]
    return context

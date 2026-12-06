import base64


def beforeAll(context, metadata):
    suite = context["suite"]
    suite["tests"][0]["vars"]["value"] += " " + metadata["hookName"]
    return {"suite": suite}


def get_var(name, prompt, variables):
    if variables.get("describe"):
        encoded = base64.b64encode(prompt.encode()).decode()
        return {"output": f" {name}/{encoded}/{variables['message']} "}
    return variables["result"]

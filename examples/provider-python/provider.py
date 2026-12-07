"""Scripted Python provider functions; these do not call a hosted service."""


def call_api(prompt, options, context):
    return {"output": f"Scripted: {prompt}"}


def some_other_function(prompt, options, context):
    return {"output": f"Scripted: {prompt.upper()}"}


async def async_provider(prompt, options, context):
    return {"output": f"Scripted async: {prompt}"}

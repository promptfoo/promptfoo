from langchain_core.prompts import ChatPromptTemplate
from langchain_core.runnables import RunnableLambda

_ANSWERS = {
    "Which color is assigned to ticket DEMO-001?": "violet",
    "What is the fictional support desk called?": "Demo Desk",
}


def _scripted_answer(value):
    question = value.to_messages()[-1].content
    if question not in _ANSWERS:
        raise ValueError("unsupported authored question")
    return _ANSWERS[question]


def call_api(prompt, options, context):
    """Exercise a local LangChain runnable without a hosted model."""
    try:
        template = ChatPromptTemplate.from_messages([("user", "{question}")])
        return {
            "output": (template | RunnableLambda(_scripted_answer)).invoke(
                {"question": prompt}
            )
        }
    except Exception:
        return {"error": "Local LangChain pipeline failed"}

"""Answer questions using the same collection and embeddings as ingestion."""

from functools import cache

from ingest import open_store
from langchain_openai import ChatOpenAI


@cache
def load_corpus():
    db = open_store()
    if not db.get(limit=1, include=[])["ids"]:
        raise ValueError("No SEC filings found. Run python ingest.py first.")
    return db


def call_api(prompt: str, options: dict, context: dict) -> dict:
    k = options.get("config", {}).get("topK", 5)
    docs = load_corpus().similarity_search(prompt, k=k)
    passages = "\n\n".join(doc.page_content for doc in docs)
    chat = ChatOpenAI(model="gpt-6-luna", reasoning_effort="none", temperature=0)
    response = chat.invoke(
        [
            ("system", "Answer in detail using only the supplied SEC filings."),
            ("human", f"Filings:\n{passages}\n\nQuestion: {prompt}"),
        ]
    )
    return {"output": response.content}

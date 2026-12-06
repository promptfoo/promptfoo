"""Promptfoo provider that retrieves help-center passages from Qdrant.

The provider indexes the Markdown files in ``docs/`` the first time it runs:
every ``##`` section becomes one point with a dense vector (BGE small) and a
sparse BM25 vector, both computed locally with FastEmbed. No API keys needed.

By default Qdrant runs in-process (``:memory:``). Set ``QDRANT_URL`` (and
``QDRANT_API_KEY`` for Qdrant Cloud) to use a real server instead.
"""

import os
import re
from pathlib import Path
from typing import Any

from fastembed import SparseTextEmbedding, TextEmbedding
from qdrant_client import QdrantClient, models

DOCS_DIR = Path(__file__).resolve().parent / "docs"
COLLECTION = os.getenv("QDRANT_COLLECTION", "promptfoo_rag_qdrant")
DENSE_MODEL = "BAAI/bge-small-en-v1.5"
SPARSE_MODEL = "Qdrant/bm25"

_state: dict[str, Any] = {}


def load_sections(docs_dir: Path = DOCS_DIR) -> list[dict[str, str]]:
    """Split every Markdown file into one record per ``##`` section."""
    sections = []
    for path in sorted(docs_dir.glob("*.md")):
        for block in re.split(
            r"^## ", path.read_text(encoding="utf-8"), flags=re.MULTILINE
        )[1:]:
            heading, _, body = block.partition("\n")
            sections.append(
                {
                    "source": f"{path.stem}#{heading.strip()}",
                    "text": f"{heading.strip()}. {' '.join(body.split())}",
                }
            )
    return sections


def _setup() -> tuple[QdrantClient, TextEmbedding, SparseTextEmbedding]:
    if _state:
        return _state["client"], _state["dense"], _state["sparse"]

    url = os.getenv("QDRANT_URL")
    client = (
        QdrantClient(url=url, api_key=os.getenv("QDRANT_API_KEY"))
        if url
        else QdrantClient(":memory:")
    )
    dense = TextEmbedding(DENSE_MODEL)
    sparse = SparseTextEmbedding(SPARSE_MODEL)

    sections = load_sections()
    texts = [s["text"] for s in sections]
    dense_vectors = list(dense.embed(texts))
    # Fill the collection only if this run created it (or lost the race to
    # create it) or it is still empty; never touch a collection with data.
    fill = not client.collection_exists(COLLECTION)
    if fill:
        try:
            client.create_collection(
                COLLECTION,
                vectors_config={
                    "dense": models.VectorParams(
                        size=len(dense_vectors[0]), distance=models.Distance.COSINE
                    )
                },
                sparse_vectors_config={
                    "bm25": models.SparseVectorParams(modifier=models.Modifier.IDF)
                },
            )
        except Exception:
            # Another worker created it first; anything else is a real error.
            if not client.collection_exists(COLLECTION):
                raise
    if fill or not client.count(COLLECTION, exact=True).count:
        # Fixed ids make this idempotent across concurrent workers.
        client.upsert(
            COLLECTION,
            points=[
                models.PointStruct(
                    id=i,
                    vector={
                        "dense": d.tolist(),
                        "bm25": models.SparseVector(
                            indices=s.indices.tolist(), values=s.values.tolist()
                        ),
                    },
                    payload=section,
                )
                for i, (section, d, s) in enumerate(
                    zip(sections, dense_vectors, sparse.embed(texts))
                )
            ],
        )

    _state.update(client=client, dense=dense, sparse=sparse)
    return client, dense, sparse


def retrieve(query: str, mode: str = "hybrid", top_k: int = 2) -> list[dict[str, Any]]:
    """Return the top sections for ``query`` using dense or hybrid search."""
    client, dense, sparse = _setup()
    dense_query = next(iter(dense.query_embed(query))).tolist()

    if mode == "dense":
        response = client.query_points(
            COLLECTION, query=dense_query, using="dense", limit=top_k
        )
    elif mode == "hybrid":
        sparse_query = next(iter(sparse.query_embed(query)))
        depth = max(10, top_k * 2)
        response = client.query_points(
            COLLECTION,
            prefetch=[
                models.Prefetch(query=dense_query, using="dense", limit=depth),
                models.Prefetch(
                    query=models.SparseVector(
                        indices=sparse_query.indices.tolist(),
                        values=sparse_query.values.tolist(),
                    ),
                    using="bm25",
                    limit=depth,
                ),
            ],
            query=models.FusionQuery(fusion=models.Fusion.RRF),
            limit=top_k,
        )
    else:
        raise ValueError(f"Unknown mode {mode!r}, expected 'dense' or 'hybrid'")

    return [
        {"source": p.payload["source"], "text": p.payload["text"], "score": p.score}
        for p in response.points
        if p.payload
    ]


def call_api(
    prompt: str, options: dict[str, Any], context: dict[str, Any]
) -> dict[str, Any]:
    config = options.get("config", {})
    hits = retrieve(prompt, config.get("mode", "hybrid"), int(config.get("topK", 2)))
    return {"output": "\n\n".join(f"[{h['source']}] {h['text']}" for h in hits)}

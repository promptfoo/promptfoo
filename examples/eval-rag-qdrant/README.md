# eval-rag-qdrant (Qdrant Retrieval Eval)

You can run this example with:

```bash
npx promptfoo@latest init --example eval-rag-qdrant
cd eval-rag-qdrant
```

## Usage

This example evaluates the retrieval step of a RAG pipeline on its own. It compares two retrieval setups in [Qdrant](https://qdrant.tech) over a small help center for a fictional router:

- `qdrant-dense`: dense vector search only.
- `qdrant-hybrid`: dense search plus BM25 keyword search, merged with Reciprocal Rank Fusion.

The provider in `retrieve.py` splits every `##` section of the files in `docs/` into one point, embeds it locally with [FastEmbed](https://github.com/qdrant/fastembed) (`BAAI/bge-small-en-v1.5` for dense, `Qdrant/bm25` for sparse) and returns the top passages, each prefixed with its source, for example `[error-codes#E-417]`. The tests check which passage comes first, so no LLM and no API key is needed.

This example requires Python 3.10 or later.

1. Create a Python virtual environment: `python3 -m venv venv`
1. Enter the environment: `source venv/bin/activate`
1. Install the dependencies: `python -m pip install -r requirements.txt`
1. Run the eval:

```bash
npx promptfoo@latest eval --no-cache
```

Keep the virtual environment active when running the eval, or set `PROMPTFOO_PYTHON=./venv/bin/python` so Promptfoo can import the packages from `requirements.txt`. The first run downloads the two embedding models (about 70 MB) into the FastEmbed cache.

View the results with `npx promptfoo@latest view`.

Expected result: `qdrant-hybrid` passes all 7 tests. `qdrant-dense` misses the test that pastes only an error code (`E-101`): the dense embedding of a bare code is close to every other code, while BM25 matches the exact token.

## Use your own Qdrant server

By default Qdrant runs in memory inside the provider process and the docs are indexed on the first call. To use a server or Qdrant Cloud instead, set:

```bash
export QDRANT_URL=http://localhost:6333
export QDRANT_API_KEY=...            # only for Qdrant Cloud
export QDRANT_COLLECTION=my_docs     # optional, default promptfoo_rag_qdrant
```

If the collection does not exist yet, the provider creates it and indexes `docs/` into it. To evaluate your own data, point `QDRANT_COLLECTION` at a collection with the same named vectors (`dense` and `bm25`) and `source` and `text` payload fields, then replace the tests in `promptfooconfig.yaml` with your own questions and expected sources.

The provider reads `mode` (`dense` or `hybrid`) and `topK` from its `config`, so you can add more providers to compare other settings side by side.

## Tests

After installing the requirements, run the provider tests from this example directory:

```bash
python -m unittest -v retrieve_test.py
```

They index the docs in memory and check section splitting, dense and hybrid ranking, and the provider output format. They download the embedding models on the first run but need no API key.

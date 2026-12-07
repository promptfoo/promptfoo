# eval-rag-full (RAG Evaluation)

Build a local Chroma index from 20 public SEC-filing PDFs, then ask nine fixed questions through a Python RAG provider. Ingestion downloads the PDFs from a Google Cloud Storage bucket and sends their extracted chunks to OpenAI for `text-embedding-3-large` embeddings. The index stays in the example's `db` directory.

The default evaluation embeds each question with OpenAI, retrieves local chunks, and sends the question and retrieved text to OpenAI's `gpt-4.1-mini` chat model. An uncached run normally makes nine embedding and nine chat requests. It has no assertions or judge, so it records answers without checking them. Charges depend on the document chunks, tokens, retries, and reruns.

## Usage

Use Python 3.10 or later. Hold `npx promptfoo@latest init --example eval-rag-full` for release 0.126.0: its ingestion path lacks this checkout's bounded, all-files-success gate. After installing the repository's reviewed Node dependencies, set `OPENAI_API_KEY` and run from the repository root:

```bash
python3 -m venv examples/eval-rag-full/venv
examples/eval-rag-full/venv/bin/python -m pip install -r examples/eval-rag-full/requirements.txt
examples/eval-rag-full/venv/bin/python examples/eval-rag-full/ingest.py
PROMPTFOO_PYTHON=examples/eval-rag-full/venv/bin/python npm run local -- eval -c examples/eval-rag-full/promptfooconfig.yaml --no-cache --no-share --no-write
```

On Windows, use `examples\eval-rag-full\venv\Scripts\python.exe` and set `PROMPTFOO_PYTHON` to that executable before evaluation.

Each PDF request rejects redirects, has connection and read-inactivity timeouts, accepts at most 20 MiB, and checks for a PDF signature. If any download or parse fails, or no chunks are produced, ingestion exits before updating Chroma. A previous database remains in place; do not mistake it for a refreshed index. An embedding or storage failure can still leave a partially updated database. Successful repeated ingestion adds documents to the existing collection and can create duplicates; the script does not reset or deduplicate it.

For the optional comparison:

```bash
PROMPTFOO_PYTHON=examples/eval-rag-full/venv/bin/python npm run local -- eval -c examples/eval-rag-full/promptfooconfig.with-asserts.yaml --no-cache --no-share --no-write
```

This runs nine questions at `topK: 5` and `topK: 10`: normally 18 embedding and 18 chat requests, plus up to 10 paid model-rubric grading attempts. With the documented `OPENAI_API_KEY` and no override, the default grader is OpenAI `gpt-6-sol`; it receives the response and rubric. An explicit grader can change that destination. The last question has no assertion, and a passing text check does not establish that every answer is supported by the filings. The Chroma index remains on disk. These commands use `--no-write` for Promptfoo results; omitting it can persist evaluation data locally.

## Tests

After installing the requirements, run the PDF ingestion tests from the repository root:

```bash
examples/eval-rag-full/venv/bin/python -m unittest discover -s examples/eval-rag-full/tests -v
```

They use a local HTTP server and generated PDFs; they do not need an API key or download the filings.

In a repository checkout with its Node dependencies and this example's Python requirements installed, run the Linux/macOS integration smoke from the repository root:

```bash
examples/eval-rag-full/venv/bin/python examples/eval-rag-full/tests/smoke_cli.py
```

The smoke persists two document batches, reopens Chroma through the Python provider, and evaluates the nine-question config against local embedding and chat APIs. It uses no API credentials or paid model calls. It copies a hash-verified tokenizer vocabulary from the existing cache without modifying it, or downloads the vocabulary into a temporary cache using your proxy and CA settings. Model API calls remain local and bypass those proxies. Check the installed Promptfoo version’s startup and telemetry behavior; the smoke is not a guarantee of zero outbound traffic.

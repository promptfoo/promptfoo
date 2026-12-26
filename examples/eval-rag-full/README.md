# eval-rag-full (Rag Full)

You can run this example with:

```bash
npx promptfoo@latest init --example eval-rag-full
cd eval-rag-full
```

## Usage

This RAG example allows you to ask questions over a number of public company SEC filings. It uses LangChain, but the flow is representative of any RAG solution.

There are 3 parts:

1. `ingest.py`: Chunks and loads PDFs into a vector database (PDFs are pulled from a public Google Cloud bucket)

1. `retrieve.py`: Promptfoo-compatible provider that answers RAG questions using the database.

1. `promptfooconfig.yaml`: Test inputs and requirements.

This example requires Python 3.10 or later.

To get started:

1. Set the OPENAI_API_KEY environment variable.

1. Create a python virtual environment: `python3 -m venv venv`

1. Enter the environment: `source venv/bin/activate`

1. Install python dependencies: `python -m pip install -r requirements.txt`

1. Run `ingest.py` to create the vector database: `python ingest.py`

PDF downloads use a 10-second connection timeout and a 60-second read-inactivity timeout. The loader rejects redirects and limits each PDF to 20 MiB. If a file fails to download or yields no text, ingestion stops before embedding or writing to the vector store. The embedding and answer requests use your OpenAI account.

After a failed embedding request, rerun ingestion with the same files. It embeds them again but reuses chunk IDs. Start with a fresh database if you change the files or chunking, or if you created the store with an older version of this example.

Edit `promptfooconfig.yaml` to change the questions and `retrieve.py` to change how context is loaded. Run the evaluation with

```bash
npx promptfoo@latest eval --no-cache
```

Promptfoo is a Node.js CLI, but the `file://retrieve.py` provider runs inside Python. Keep the virtual environment active when running the eval, or set `PROMPTFOO_PYTHON=./venv/bin/python` so Promptfoo can import the packages from `requirements.txt`.

Afterwards, you can view the results by running `npx promptfoo@latest view`

See `promptfooconfig.with-asserts.yaml` for a more complete example that compares the performance of two RAG configurations. The smaller retrieval configuration is intentionally expected to miss a couple of details so the comparison view demonstrates failures as well as passes.

## Tests

After installing the requirements, run the PDF ingestion tests from this example directory:

```bash
python -m unittest discover -s tests -v
```

These tests use a local HTTP server and generated PDFs. They do not need an API key or download the SEC filings.

In a repository checkout with its Node dependencies and this example's Python requirements installed, run the Linux/macOS integration smoke from the repository root:

```bash
python examples/eval-rag-full/tests/smoke_cli.py
```

The smoke persists two document batches, reopens Chroma through the Python provider, and evaluates the nine-question config against local embedding and chat APIs. It uses no API credentials or paid model calls. It copies a hash-verified tokenizer vocabulary from the existing cache without modifying it, or downloads the vocabulary into a temporary cache using your proxy and CA settings. Model API calls remain local and bypass those proxies.

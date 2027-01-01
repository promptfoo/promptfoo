"""
PDF document ingestion script for RAG implementation.
Loads PDF files from a remote source in parallel, splits them into chunks,
and stores them in a Chroma vector database.
"""

from __future__ import annotations

import concurrent.futures
import logging
import os
from pathlib import Path
from urllib.parse import quote

from langchain_chroma import Chroma
from langchain_core.documents import Document
from langchain_openai import OpenAIEmbeddings
from langchain_text_splitters import RecursiveCharacterTextSplitter
from pdf_loader import load_pdf_pages
from tqdm import tqdm

EXAMPLE_DIR: Path = Path(__file__).resolve().parent
CHROMA_PATH: str = str(EXAMPLE_DIR / "db")
BASE_URL: str = "https://storage.googleapis.com/promptfoo-public-1/examples/rag-sec/"
CHUNK_SIZE: int = 500
CHUNK_OVERLAP: int = 50
MAX_WORKERS: int = 5
OPENAI_AI_EMBEDDING_MODEL: str = "text-embedding-3-large"

PDF_FILES = [
    f"{period} {ticker}.pdf"
    for period in ("2022 Q3", "2023 Q1", "2023 Q2", "2023 Q3")
    for ticker in ("AAPL", "AMZN", "INTC", "MSFT", "NVDA")
]


def process_single_pdf(pdf_file: str) -> list[Document]:
    try:
        pages = load_pdf_pages(BASE_URL + quote(pdf_file))
        splitter = RecursiveCharacterTextSplitter(
            chunk_size=CHUNK_SIZE, chunk_overlap=CHUNK_OVERLAP
        )
        chunks = splitter.split_documents(pages)
    except Exception as error:
        raise RuntimeError(f"Could not process {pdf_file}") from error
    if not chunks:
        raise RuntimeError(f"No text from {pdf_file}")
    return chunks


def process_pdfs() -> list[Document]:
    """Download every document before writing any embeddings."""
    chunks = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
        documents = executor.map(process_single_pdf, PDF_FILES)
        for batch in tqdm(documents, total=len(PDF_FILES), desc="Processing PDFs"):
            chunks.extend(batch)
    return chunks


def open_store() -> Chroma:
    return Chroma(
        embedding_function=OpenAIEmbeddings(model=OPENAI_AI_EMBEDDING_MODEL),
        persist_directory=CHROMA_PATH,
        collection_name="rag_collection",
    )


def create_vector_store(chunks: list[Document], batch_size: int = 100) -> None:
    db = open_store()
    # executor.map keeps the corpus order stable. Upsert the same IDs on retry.
    with tqdm(total=len(chunks), desc="Embedding documents") as progress:
        for start in range(0, len(chunks), batch_size):
            batch = chunks[start : start + batch_size]
            db.add_documents(batch, ids=[str(start + i) for i in range(len(batch))])
            progress.update(len(batch))

    logging.info(f"Vector store created and persisted to {CHROMA_PATH}")


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    if not os.getenv("OPENAI_API_KEY"):
        raise ValueError("OPENAI_API_KEY environment variable is not set")
    chunks = process_pdfs()
    if chunks:
        create_vector_store(chunks)


if __name__ == "__main__":
    main()

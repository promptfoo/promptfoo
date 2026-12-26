"""Load remote PDF pages with the metadata used by the RAG example."""

from datetime import datetime
from io import BytesIO

import requests
from langchain_core.documents import Document
from pypdf import PdfReader

MAX_PDF_BYTES = 20 * 1024 * 1024


def load_pdf_pages(
    url: str, *, timeout: tuple[float, float] = (10, 60)
) -> list[Document]:
    """Load pages with finite connection and read-inactivity timeouts, in seconds."""
    with BytesIO() as pdf_stream:
        with requests.get(
            url, timeout=timeout, stream=True, allow_redirects=False
        ) as response:
            if response.status_code != 200:
                raise ValueError(f"PDF download returned HTTP {response.status_code}")
            length = response.headers.get("Content-Length")
            if length is not None and (
                not length.isdecimal() or int(length) > MAX_PDF_BYTES
            ):
                raise ValueError("Invalid or excessive PDF Content-Length")
            for chunk in response.iter_content(chunk_size=64 * 1024):
                if pdf_stream.tell() + len(chunk) > MAX_PDF_BYTES:
                    raise ValueError("PDF download exceeds size limit")
                pdf_stream.write(chunk)
        pdf_stream.seek(0)
        if pdf_stream.read(5) != b"%PDF-":
            raise ValueError("Missing PDF signature")
        pdf_stream.seek(0)
        reader = PdfReader(pdf_stream)
        raw = {"producer": "PyPDF", "creator": "PyPDF", "creationdate": ""}
        raw.update(reader.metadata or {})
        raw.update(source=url, total_pages=len(reader.pages))
        metadata = {}
        for original_key, original_value in raw.items():
            key = original_key.removeprefix("/").lower()
            value = (
                original_value
                if type(original_value) in (str, int)
                else str(original_value)
            )
            if key in ("creationdate", "moddate"):
                try:
                    value = datetime.strptime(
                        value.replace("'", ""), "D:%Y%m%d%H%M%S%z"
                    ).isoformat("T")
                except ValueError:
                    # Preserve unparseable date metadata as its original string.
                    pass
            elif key not in ("page_count", "file_path") and isinstance(value, str):
                value = value.strip()
            metadata[key] = value
            if key in ("page_count", "file_path"):
                metadata[{"page_count": "total_pages", "file_path": "source"}[key]] = (
                    value
                )
        labels = reader.page_labels
        return [
            Document(
                page_content=page.extract_text(extraction_mode="plain").strip(),
                metadata={**metadata, "page": index, "page_label": labels[index]},
            )
            for index, page in enumerate(reader.pages)
        ]

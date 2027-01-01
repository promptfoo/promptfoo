"""Check PDF extraction and ingestion using an actual local HTTP server."""

import os
import subprocess
import sys
import textwrap
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import requests
from pypdf import PdfWriter
from pypdf.generic import (
    ArrayObject,
    DecodedStreamObject,
    DictionaryObject,
    NameObject,
    NumberObject,
)

# The shared example runner invokes this suite from the repository root.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pdf_loader import load_pdf_pages


def make_pdf() -> bytes:
    writer = PdfWriter()
    for text in ["First page", "Second page", ""]:
        page = writer.add_blank_page(612, 792)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        page[NameObject("/Resources")] = DictionaryObject(
            {
                NameObject("/Font"): DictionaryObject(
                    {NameObject("/F1"): writer._add_object(font)}
                )
            }
        )
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 10 Tf 24 740 Td ({text}) Tj ET".encode())
        page[NameObject("/Contents")] = writer._add_object(stream)
    writer.add_metadata(
        {
            "/Producer": "Fixture",
            "/Creator": "  PDF author  ",
            "/Title": "  Report  ",
            "/CreationDate": "D:20240203040506+02'00'",
            "/ModDate": "unknown",
            "/file_path": "  original  ",
            "/page_count": "  3  ",
        }
    )
    writer._info[NameObject("/number")] = NumberObject(7)
    writer.set_page_label(0, 2, style="/r")
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def make_repeated_page_tree_pdf() -> bytes:
    """Small shared-page graph exercising pypdf's copied-entry budget.

    Based on the regression described in py-pdf/pypdf#4290, with a lowered
    parser budget in the child so even an unfixed reader only expands 64 pages.
    """
    writer = PdfWriter()
    page = writer.add_blank_page(612, 792)
    for index in range(8):
        page[NameObject(f"/Fixture{index}")] = NumberObject(0)
    intermediate = writer._add_object(
        DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Pages"),
                NameObject("/Kids"): ArrayObject([page.indirect_reference] * 8),
                NameObject("/Count"): NumberObject(8),
            }
        )
    )
    root = writer._pages.get_object()
    root[NameObject("/Kids")] = ArrayObject([intermediate] * 8)
    root[NameObject("/Count")] = NumberObject(64)
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


class PDFLoaderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        pdf = make_pdf()
        repeated_pages = make_repeated_page_tree_pdf()
        cls.release_stalled_request = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args) -> None:
                pass

            def do_GET(self) -> None:
                if self.path == "/stalled.pdf":
                    cls.release_stalled_request.wait(timeout=5)
                    return
                if self.path == "/redirect.pdf":
                    self.send_response(302)
                    self.send_header("Location", "/report%20one.pdf")
                    self.end_headers()
                    return
                status, content = {
                    "/report%20one.pdf": (200, pdf),
                    "/invalid.pdf": (200, b"not a PDF"),
                    "/partial.pdf": (206, pdf),
                    "/repeated-pages.pdf": (200, repeated_pages),
                    # Incomplete xref regression from py-pdf/pypdf#4289.
                    "/stuck-xref.pdf": (
                        200,
                        b"%PDF-1.4\nstartxref\n28\n%%EOF\nxref\n1 0\naaa",
                    ),
                }.get(self.path, (404, b"missing"))
                self.send_response(status)
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}/"
        cls.proxy_environment = patch.dict(
            os.environ, {"NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"}
        )
        cls.proxy_environment.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        cls.proxy_environment.stop()

    def test_page_text_and_metadata_keep_the_source_url(self) -> None:
        url = self.base_url + "report%20one.pdf"
        with patch("pdf_loader.requests.get", wraps=requests.get) as request:
            pages = load_pdf_pages(url)
        self.assertEqual(request.call_args.kwargs["timeout"], (10, 60))
        self.assertEqual(
            [page.page_content for page in pages], ["First page", "Second page", ""]
        )
        for index, page in enumerate(pages):
            self.assertEqual(
                page.metadata,
                {
                    "producer": "Fixture",
                    "creator": "PDF author",
                    "creationdate": "2024-02-03T04:05:06+02:00",
                    "title": "Report",
                    "moddate": "unknown",
                    "file_path": "  original  ",
                    "page_count": "  3  ",
                    "number": "7",
                    "source": url,
                    "total_pages": 3,
                    "page": index,
                    "page_label": ["i", "ii", "iii"][index],
                },
            )

    def test_download_requires_complete_success(self) -> None:
        for filename, status in [
            ("missing.pdf", 404),
            ("partial.pdf", 206),
            ("redirect.pdf", 302),
        ]:
            with (
                self.subTest(filename=filename),
                patch(
                    "requests.Response.iter_content",
                    side_effect=AssertionError("Unexpected body read"),
                ),
                self.assertRaisesRegex(ValueError, str(status)),
            ):
                load_pdf_pages(self.base_url + filename)

    def test_declared_and_streamed_size_limits_before_parsing(self) -> None:
        pdf = make_pdf()
        size = len(pdf)
        with (
            patch("pdf_loader.MAX_PDF_BYTES", size),
            patch("pdf_loader.requests.get") as get,
        ):
            response = get.return_value.__enter__.return_value
            response.status_code = 200
            response.headers = {}
            response.iter_content.return_value = [pdf]
            self.assertEqual(len(load_pdf_pages(self.base_url)), 3)

            with patch("pdf_loader.PdfReader") as reader:
                response.iter_content.reset_mock()
                for length in ("invalid", str(size + 1)):
                    response.headers = {"Content-Length": length}
                    with self.assertRaisesRegex(ValueError, "Content-Length"):
                        load_pdf_pages(self.base_url)
                response.iter_content.assert_not_called()

                response.headers = {}
                response.iter_content.return_value = [pdf, b"x"]
                with self.assertRaisesRegex(ValueError, "size limit"):
                    load_pdf_pages(self.base_url)
                reader.assert_not_called()

    def test_empty_store_stops_before_model_requests(self) -> None:
        import retrieve

        with patch.object(retrieve, "open_store") as store:
            store.return_value.get.return_value = {"ids": []}
            with self.assertRaisesRegex(ValueError, "ingest.py"):
                retrieve.call_api("What changed?", {}, {})
            store.return_value.similarity_search.assert_not_called()

    def test_missing_file_prevents_partial_ingestion(self) -> None:
        import ingest

        with (
            patch.dict(os.environ, {"OPENAI_API_KEY": "local-test-key"}),
            patch.object(ingest, "BASE_URL", self.base_url),
            patch.object(ingest, "PDF_FILES", ["report one.pdf", "missing.pdf"]),
            patch.object(ingest, "create_vector_store") as store,
            self.assertRaisesRegex(RuntimeError, "missing.pdf"),
        ):
            ingest.main()
        store.assert_not_called()

    def test_malformed_pdf_fails(self) -> None:
        with self.assertRaisesRegex(ValueError, "PDF signature"):
            load_pdf_pages(self.base_url + "invalid.pdf")

    def test_parser_security_regressions(self) -> None:
        # A vulnerable xref parser loops indefinitely. Keep it in a child with
        # a hard timeout; a timeout, crash, or unrelated exception is a failure.
        script = textwrap.dedent(
            """
            import logging
            import sys
            from pypdf import get_configuration, overwrite_configuration
            from pypdf.errors import LimitReachedError, PdfReadError
            sys.path.insert(0, sys.argv[4])
            from pdf_loader import load_pdf_pages

            logging.disable(logging.CRITICAL)
            if hasattr(get_configuration(), "page_tree_maximum_page_entries"):
                overwrite_configuration(page_tree_maximum_page_entries=32)
            expected = {"LimitReachedError": LimitReachedError,
                        "PdfReadError": PdfReadError}[sys.argv[2]]
            try:
                load_pdf_pages(sys.argv[1])
            except expected as error:
                assert str(error) == sys.argv[3], str(error)
                print("expected parser rejection")
            else:
                raise AssertionError("Parser accepted the regression fixture")
            """
        )
        for filename, error, message in (
            (
                "repeated-pages.pdf",
                "LimitReachedError",
                "Maximum page tree page entry limit exceeded!",
            ),
            (
                "stuck-xref.pdf",
                "PdfReadError",
                "Xref parsing stuck at position 33: b'aaa'",
            ),
        ):
            with self.subTest(filename=filename):
                result = subprocess.run(
                    [
                        sys.executable,
                        "-c",
                        script,
                        self.base_url + filename,
                        error,
                        message,
                        str(Path(__file__).resolve().parents[1]),
                    ],
                    cwd=Path(__file__).resolve().parents[1],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), "expected parser rejection")

    def test_stalled_download_times_out(self) -> None:
        try:
            with self.assertRaises(requests.exceptions.ReadTimeout):
                load_pdf_pages(self.base_url + "stalled.pdf", timeout=(1, 0.05))
        finally:
            self.release_stalled_request.set()

    def test_ingestion_keeps_filename_and_page_metadata(self) -> None:
        import ingest

        with patch.object(ingest, "BASE_URL", self.base_url):
            chunks = ingest.process_single_pdf("report one.pdf")
            self.assertEqual(
                [chunk.page_content for chunk in chunks], ["First page", "Second page"]
            )
            self.assertEqual([chunk.metadata["page"] for chunk in chunks], [0, 1])
            for chunk in chunks:
                self.assertEqual(
                    chunk.metadata["source"], self.base_url + "report%20one.pdf"
                )
            with (
                patch.object(ingest, "load_pdf_pages", return_value=[]),
                self.assertRaisesRegex(RuntimeError, "No text from empty.pdf"),
            ):
                ingest.process_single_pdf("empty.pdf")
            with (
                patch.object(
                    ingest,
                    "load_pdf_pages",
                    side_effect=requests.exceptions.ReadTimeout("Download stalled"),
                ),
                self.assertRaisesRegex(RuntimeError, "stalled.pdf") as exc,
            ):
                ingest.process_single_pdf("stalled.pdf")
            self.assertIsInstance(
                exc.exception.__cause__, requests.exceptions.ReadTimeout
            )


if __name__ == "__main__":
    unittest.main()

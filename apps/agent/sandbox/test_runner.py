import base64
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import runner


class RunnerTests(unittest.TestCase):
    def test_transport_budget_counts_bytes_before_parsing_json(self):
        payload = b'{"files":[]}'
        self.assertEqual(runner.MAX_TRANSPORT_BYTES, 72_000_000)
        with patch.object(runner, "MAX_TRANSPORT_BYTES", len(payload)):
            self.assertEqual(runner.read_job(BytesIO(payload)), {"files": []})
            with self.assertRaisesRegex(ValueError, "72 MB"):
                runner.read_job(BytesIO(payload + b" "))

    def test_aggregate_raw_boundary_with_different_base64_padding(self):
        self.assertEqual(runner.MAX_INPUT_BYTES, 48 * 1024 * 1024)
        files = [{"path": "main.tex", "data": "YQ=="}, {"path": "a.png", "data": "YWI="}]
        with patch.object(runner, "MAX_INPUT_BYTES", 3):
            with tempfile.TemporaryDirectory() as temp:
                runner.stage(files, Path(temp))
                self.assertEqual((Path(temp) / "a.png").read_bytes(), b"ab")
            files[1]["data"] = "YWJj"  # Same encoded length but one extra byte.
            with patch("runner.subprocess.run") as run:
                with self.assertRaisesRegex(ValueError, "48 MiB"):
                    runner.compile_job({"engine": "pdflatex", "files": files})
                run.assert_not_called()

    def test_oversized_file_or_count_stops_before_decoding(self):
        file = {"path": "main.tex", "data": "YWJjZA=="}
        with patch.object(runner, "MAX_INPUT_BYTES", 3), patch("runner.base64.b64decode") as decode:
            with tempfile.TemporaryDirectory() as temp:
                with self.assertRaisesRegex(ValueError, "48 MiB"):
                    runner.stage([file], Path(temp))
                with self.assertRaisesRegex(ValueError, "200 files"):
                    runner.stage([file] * 201, Path(temp))
            decode.assert_not_called()

    def test_source_boundaries(self):
        for path in ["../main.tex", "/etc/shadow", "a/../x.tex", "latexmkrc", ".latexmkrc", "bad.sh", "a\\x.png"]:
            with self.subTest(path=path), tempfile.TemporaryDirectory() as temp:
                with self.assertRaises(ValueError):
                    runner.stage([{"path": path, "data": ""}], Path(temp))

    def test_engines_use_fixed_commands(self):
        files = [{"path": "main.tex", "data": base64.b64encode(b"hello").decode()}]
        for engine in runner.ENGINES:
            with patch("runner.subprocess.run") as run:
                runner.compile_job({"engine": engine, "files": files})
                args = run.call_args.args[0]
                self.assertIn("-norc", args)
                self.assertIn("-no-shell-escape", args)
                self.assertEqual(args[-1], "main.tex")
                self.assertLessEqual(run.call_args.kwargs["timeout"], 120)
        with self.assertRaises(KeyError):
            runner.compile_job({"engine": "arbitrary", "files": files})

import base64
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import runner


class RunnerTests(unittest.TestCase):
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

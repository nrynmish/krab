"""Executed only inside the isolated KRAB image. No paths are shared with the host."""
import base64
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile

ENGINES = {"pdflatex": "-pdf", "xelatex": "-xelatex", "lualatex": "-lualatex"}


def stage(files, root):
    total = 0
    if len(files) > 200:
        raise ValueError("Too many files")
    for f in files:
        parts = f["path"].split("/")
        if not all(re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_. -]*", p) for p in parts):
            raise ValueError("Invalid path")
        dest = root.joinpath(*parts)
        if f["path"].lower() == "main.pdf" or dest.suffix.lower() not in {
            ".tex", ".bib", ".cls", ".sty", ".bst", ".txt", ".csv",
            ".dat", ".png", ".jpeg", ".jpg", ".webp", ".pdf"
        }:
            raise ValueError("Invalid source extension")
        data = base64.b64decode(f["data"], validate=True)
        total += len(data)
        if total > 48 * 1024 * 1024:
            raise ValueError("Project too large")
        dest.parent.mkdir(exist_ok=True, parents=True)
        with dest.open("xb") as out:
            out.write(data)
    if not (root / "main.tex").is_file():
        raise ValueError("Missing main.tex")


def compile_job(job):
    engine = ENGINES[job["engine"]]
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        root = Path(tmp)
        stage(job["files"], root)
        os.environ.update(openin_any="p", openout_any="p", shell_escape="f")
        args = ["latexmk", "-norc", engine, "-no-shell-escape", "-interaction=nonstopmode",
                "-halt-on-error", "-file-line-error", "main.tex"]
        with tempfile.TemporaryFile() as log:
            result = subprocess.run(args, cwd=root, stdin=subprocess.DEVNULL, stdout=log,
                                    stderr=subprocess.STDOUT, timeout=110, check=False)
            log.seek(max(0, log.tell() - 60000))
            output = {"log": log.read().decode("utf-8", "replace")}
        pdf = root / "main.pdf"
        if result.returncode == 0 and pdf.is_file() and not pdf.is_symlink():
            if pdf.stat().st_size > 14_000_000:
                raise ValueError("PDF exceeds 14 MB")
            output["pdf"] = base64.b64encode(pdf.read_bytes()).decode("ascii")
        return output


if __name__ == "__main__":
    signal.alarm(120)
    try:
        print(json.dumps(compile_job(json.load(sys.stdin))))
    except subprocess.TimeoutExpired:
        print(json.dumps({"log": "Build timed out"}))
    except Exception as error:
        print(json.dumps({"log": "Build stopped. " + str(error)[:500]}))

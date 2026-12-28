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
MAX_TRANSPORT_BYTES = 72_000_000
MAX_INPUT_BYTES = 48 * 1024 * 1024
INPUT_ERROR = "Compilation inputs exceed 48 MiB. Remove files or compress assets and compile again."


def read_job(stream):
    payload = stream.read(MAX_TRANSPORT_BYTES + 1)
    if len(payload) > MAX_TRANSPORT_BYTES:
        raise ValueError("Encoded compilation request exceeds 72 MB. Remove files or compress assets.")
    return json.loads(payload)


def stage(files, root):
    remaining = MAX_INPUT_BYTES
    if len(files) > 200:
        raise ValueError("Remove files to compile at most 200 files.")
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
        # Reject obviously oversized files before allocating decoded bytes.
        # Padding can put equal-length strings on opposite sides of the limit.
        encoded = f["data"]
        if len(encoded) > 4 * ((remaining + 2) // 3):
            raise ValueError(INPUT_ERROR)
        data = base64.b64decode(encoded, validate=True)
        remaining -= len(data)
        if remaining < 0:
            raise ValueError(INPUT_ERROR)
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
        print(json.dumps(compile_job(read_job(sys.stdin.buffer))))
    except subprocess.TimeoutExpired:
        print(json.dumps({"log": "Build timed out"}))
    except Exception as error:
        print(json.dumps({"log": "Build stopped. " + str(error)[:500]}))

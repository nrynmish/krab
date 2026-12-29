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
import threading

ENGINES = {"pdflatex": "-pdf", "xelatex": "-xelatex", "lualatex": "-lualatex"}
MAX_TRANSPORT_BYTES = 72_000_000
MAX_INPUT_BYTES = 48 * 1024 * 1024
COMPILE_SECONDS = 110
TOTAL_SECONDS = 120
INPUT_ERROR = "Compilation inputs exceed 48 MiB. Remove files or compress assets and compile again."


def read_job(stream):
    # One line. The host keeps the stream open for as long as it wants the build.
    payload = stream.readline(MAX_TRANSPORT_BYTES + 2).removesuffix(b"\n")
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
                                    stderr=subprocess.STDOUT, timeout=COMPILE_SECONDS, check=False)
            log.seek(max(0, log.tell() - 60000))
            output = {"log": log.read().decode("utf-8", "replace")}
        pdf = root / "main.pdf"
        if result.returncode == 0 and pdf.is_file() and not pdf.is_symlink():
            if pdf.stat().st_size > 14_000_000:
                raise ValueError("PDF exceeds 14 MB")
            output["pdf"] = base64.b64encode(pdf.read_bytes()).decode("ascii")
        return output


def finish(output):
    """Print the only result and end the container, whatever is still running."""
    signal.alarm(0)
    print(json.dumps(output), flush=True)
    os._exit(0)


def stop_with(stream):
    """End the container when the host closes its input or disappears."""
    stream.read(1)
    os._exit(1)


if __name__ == "__main__":
    # This process is PID 1, which ignores signals that have no handler.
    signal.signal(signal.SIGALRM, lambda *_: finish({"log": "Build timed out"}))
    signal.alarm(TOTAL_SECONDS)
    try:
        job = read_job(sys.stdin.buffer)
        threading.Thread(target=stop_with, args=[sys.stdin.buffer], daemon=True).start()
        output = compile_job(job)
    except subprocess.TimeoutExpired:
        output = {"log": "Build timed out"}
    except Exception as error:
        output = {"log": "Build stopped. " + str(error)[:500]}
    finish(output)

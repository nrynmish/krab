FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends texlive-full biber latexmk python3 && rm -rf /var/lib/apt/lists/*
ENV HOME=/tmp TEXMFVAR=/tmp/texmf-var XDG_CACHE_HOME=/tmp/cache
WORKDIR /tmp
USER 65534:65534

# Build stages pinned by digest: update.cs builds with --pull, a moving tag reruns export and cargo build.
# Shared by analyzer and onnx-export so torch and transformers install once.
FROM python:3.13-slim@sha256:ae14d4ce8771606477a81446e7ef429edd6762305fc50c84507c1041fa8285d1 AS py-base

ENV PIP_NO_CACHE_DIR=1

# CPU wheel first: later installs see torch as satisfied and skip the CUDA build
RUN pip install --index-url https://download.pytorch.org/whl/cpu torch

RUN pip install \
    transformers \
    sentencepiece

# Custom Presidio Analyzer with NerGuard-0.3B Transformer Model
FROM py-base AS analyzer

ENV PORT=5002
ENV WORKERS=1

WORKDIR /app

RUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*

RUN pip install \
    presidio-analyzer \
    flask \
    flask-cors \
    gunicorn \
    spacy \
    diskcache

# No pretrained spaCy model needed — NerGuard handles all NER.
# Presidio uses spacy.blank("en") for tokenization only.

COPY analyzer/ensemble_recognizer.py /app/ensemble_recognizer.py
COPY analyzer/anonymize.py /app/anonymize.py
COPY analyzer/conversation.py /app/conversation.py
COPY analyzer/titles.py /app/titles.py
COPY analyzer/startup.py /app/startup.py

ENV HF_HOME=/app/model-cache
ENV TRANSFORMERS_CACHE=/app/model-cache

EXPOSE 5002

# Note: workers=1 recommended due to large model memory usage
# Timeout=120 for slow model loading on first request
CMD gunicorn --bind 0.0.0.0:${PORT} --workers ${WORKERS} --timeout 120 --timeout 120 --preload startup:app

# Export GLiNER model to ONNX
FROM py-base AS onnx-export

RUN pip install gliner onnx

COPY analyzer/convert_gliner_onnx.py /convert.py
RUN python /convert.py

# Build Rust binary
FROM rust:1@sha256:4c4c8ec55be09785e6d6ac45ea9853525a73c15db74009100ac08952e773dfb8 AS builder

WORKDIR /build

COPY gliner-server/Cargo.toml gliner-server/Cargo.lock* ./
COPY gliner-server/src ./src

# load-dynamic: no ORT library needed at compile time
RUN cargo build --release

# GLiNER minimal runtime
FROM debian:trixie-slim AS gliner

# ort 2.0.0-rc.9 (pinned by gline-rs 1.0.1) requires ORT 1.20.0
ARG ORT_VERSION=1.20.0
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates file \
    && ARCH=$(uname -m) \
    && echo "=== Building for architecture: $ARCH ===" \
    && if [ "$ARCH" = "x86_64" ]; then ORT_ARCH="x64"; \
       elif [ "$ARCH" = "aarch64" ]; then ORT_ARCH="aarch64"; \
       else echo "Unsupported architecture: $ARCH" && exit 1; fi \
    && curl -fsSL "https://github.com/microsoft/onnxruntime/releases/download/v${ORT_VERSION}/onnxruntime-linux-${ORT_ARCH}-${ORT_VERSION}.tgz" \
       -o /tmp/ort.tgz \
    && tar xzf /tmp/ort.tgz -C /tmp \
    && cp -a /tmp/onnxruntime-linux-${ORT_ARCH}-${ORT_VERSION}/lib/libonnxruntime*.so* /usr/local/lib/ \
    && ldconfig \
    && rm -rf /tmp/ort* /var/lib/apt/lists/* \
    && echo "=== ORT library installed ===" \
    && ls -la /usr/local/lib/libonnxruntime* \
    && file /usr/local/lib/libonnxruntime.so

COPY --from=onnx-export /opt/gliner-onnx /opt/gliner-onnx

COPY --from=builder /build/target/release/gliner-server /usr/local/bin/gliner-server

ENV ORT_DYLIB_PATH=/usr/local/lib/libonnxruntime.so
ENV LD_LIBRARY_PATH=/usr/local/lib
ENV GLINER_MODEL_DIR=/opt/gliner-onnx
ENV PORT=5003

EXPOSE 5003

CMD ["gliner-server"]

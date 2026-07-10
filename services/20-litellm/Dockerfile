# v1.91.1
FROM ghcr.io/berriai/litellm@sha256:47afa74b495c802317712e5b8c8a65e7ca30c96636e9b618a5f8130eec72a8ee

# litellm v1.89 ships a uv-managed venv at /app/.venv with no pip/uv on PATH.
# Bring in uv from its official image to manage packages.
COPY --from=ghcr.io/astral-sh/uv:0.11.21 /uv /uvx /bin/

# Pre-install diskcache so it's baked into the image (no PyPI needed at runtime)
RUN uv pip install --python /app/.venv/bin/python3 --no-cache diskcache

# Patch for https://github.com/BerriAI/litellm/issues/21891
# TypeError: 'NoneType' object is not a mapping when extra_body is None
COPY patch_extra_body.py /tmp/patch_extra_body.py
RUN python3 /tmp/patch_extra_body.py && rm /tmp/patch_extra_body.py

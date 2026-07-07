# v1.89.2
FROM ghcr.io/berriai/litellm@sha256:adc54318fa868844c7cbc68b58149c3afc94c8dec3f53993920537ad4712a404

# litellm v1.89 ships a uv-managed venv at /app/.venv with no pip/uv on PATH.
# Bring in uv from its official image to manage packages.
COPY --from=ghcr.io/astral-sh/uv:0.11.21 /uv /uvx /bin/

# Pre-install diskcache so it's baked into the image (no PyPI needed at runtime)
RUN uv pip install --python /app/.venv/bin/python3 --no-cache diskcache

# Patch for https://github.com/BerriAI/litellm/issues/21891
# TypeError: 'NoneType' object is not a mapping when extra_body is None
COPY patch_extra_body.py /tmp/patch_extra_body.py
RUN python3 /tmp/patch_extra_body.py && rm /tmp/patch_extra_body.py

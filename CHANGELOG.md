# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-11-13

### Added

- Stagehand browser flow service for n8n (`services/20-n8n/stagehand`): scripted browser flows with cached LLM actions, reachable only from n8n via `ai-internal`, run timeout 600s, LLM timeout 300s, model must run without thinking
- Stagehand steps: `extract` scoped to a CSS selector, `attribute` located by observe, optional `extract` and `attribute`, `refreshCache` to relearn cached actions
- Stagehand run dashboard (port 3001, exposed by Caddy on port 8091): run list with token usage, cached and LLM step counts, per-flow totals, live screenshots, clear cache button per flow
- Stagehand trace flags unscoped and incomplete extracts
- Landing page: version line links to the GitHub repo, new Infomaniak and Cortecs links
- `scripts/run-update.sh` for scheduled updates, logrotate cron setup in README
- Skyvern: configurable LiteLLM URL in `.env.example`

### Changed

- n8n and LiteLLM follow floating stable tags (`n8nio/n8n:stable`, `ghcr.io/berriai/litellm:main-stable`); before the switch n8n went 2.25.7 to 2.29.9 and LiteLLM 1.84.9 to 1.93.0
- Image pinning: exact version plus digest for garage, garage-webui, appsmith, skyvern, ragflow and elasticsearch; floating tags for base images, `dpage/pgadmin4:9` and `mysql:8.0`
- Appsmith v1.99 to v2.4 (bundled MongoDB 7, migrates its database on start)
- RAGFlow stack: elasticsearch 8.11.3 to 8.19.23, valkey 8 to 9 (RAGFlow stays on v0.24.0)
- Skyvern 1.0.54 to 1.0.56, garage v2.5.0
- MinIO image moved to `cgr.dev/chainguard/minio:latest`
- Presidio: Python 3.13 to 3.15, analyzer and gliner merged into one multi-stage Dockerfile, CPU-only torch
- Package majors: eslint 10, vite 8, `@vitejs/plugin-react` 6, `@types/node` 26, YamlDotNet 18
- Update script also pulls new base images for locally built containers

### Fixed

- Skyvern: UI waits for the API heartbeat, Caddy hides the loopback-only diagnostics endpoint
- Scripts rebuild services with nested Dockerfiles; LiteLLM v1.89 installs `diskcache` via uv
- Presidio: gline-rs dependency
- RAGFlow: MinIO dependency

### Security

- vite 7.3.5 and 7.3.7, zod 4.6.6, tokio 1.53.3

## [1.0.0] initial commit - 2026-06-16

### Added

- n8n Version 2.25.7
- all Deep Swarm Services

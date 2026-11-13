# Dependency Updates

Checklist for updating images and packages in this stack. Work through every section, then fill in the "Open majors" table.

## 1. Where versions live

| What | File |
|---|---|
| Service images | `services/*/docker-compose.yml` (`image:`) |
| Build base images | `services/15-presidio/Dockerfile`, `services/15-presidio/Dockerfile.frontend`, `services/20-litellm/Dockerfile`, `services/20-n8n/stagehand/Dockerfile`, `services/90-caddy/Dockerfile` |
| npm | `services/15-presidio/frontend/package.json`, `services/20-n8n/stagehand/package.json` (always with `package-lock.json`) |
| Cargo | `services/15-presidio/gliner-server/Cargo.toml`, `Cargo.lock` |
| NuGet | `#:package` lines in `scripts/*.cs`, `scripts/lib/StackLib.csproj` |
| Caddy plugin | `xcaddy build --with github.com/greenpau/caddy-security` in `services/90-caddy/Dockerfile` (unversioned, builds latest) |

Renovate (`renovate.json`, preset `local>systag/renovate-config`) opens `renovate/*` branches. Check `git branch -r --no-merged origin/master | grep renovate` before doing an update by hand.

## 2. Image tags

Two styles, never mixed on one image:

- **Floating, no digest.** Moves on every `docker compose pull` or `--pull` build (`scripts/update.cs`). Never add a digest to these:
  `n8nio/n8n:stable`, `nextcloud:stable`, `amir20/dozzle:latest`, `mazzolino/restic:1`, `pgvector/pgvector:pg18`, `valkey/valkey:9`, `mysql:8.0`, `dpage/pgadmin4:9`, `cgr.dev/chainguard/minio:latest`, `ghcr.io/berriai/litellm:main-stable`, `caddy:2-builder`, `caddy:2-alpine`, `python:3.15-slim`, `rust:1`, `debian:trixie-slim`, `node:lts`, `node:lts-slim`, `busybox:stable`.
- **Exact version + digest** (`name:version@sha256:digest`). Docker pulls by digest and ignores the tag; the tag stays for humans and Renovate. Changes only by editing tag AND digest (Renovate or by hand):
  `dxflrs/garage`, `khairul169/garage-webui`, `appsmith/appsmith-ce`, `skyvern/skyvern`, `skyvern/skyvern-ui`, `infiniflow/ragflow`, `elasticsearch`.
- Get a digest with `curl -s https://hub.docker.com/v2/repositories/<ns>/<repo>/tags/<tag> | jq -r .digest` (official images: `<ns>` is `library`).
- Never pin by digest alone (no tag): nobody can tell the version.
- Locally built images (`caddy-security:local`, `presidio-analyzer-nerguard`, `gliner-server`, `pii-analyzer-frontend`) and internal stages (`FROM py-base`) have no registry tag.
- Check that all pins resolve: `grep -rhoE '(image:|FROM) +[^ ]+@sha256:[0-9a-f]{64}' services | awk '{print $2}' | sort -u | xargs -n1 docker buildx imagetools inspect >/dev/null && echo ok`

## 3. Coupled versions (update together or not at all)

- **stagehand + zod:** `@browserbasehq/stagehand` pins `zod` exactly. The top-level `zod` in `services/20-n8n/stagehand/package.json` must equal stagehand's pinned version, or `tsc` fails in `src/runner.ts` (two zod copies, incompatible types). Check with `npm ls zod`: only one version, all `deduped`. Do not bump `zod` alone.
- **RAGFlow stack:** `mysql`, `elasticsearch`, `valkey` in `services/20-ragflow/docker-compose.yml` follow upstream `docker/docker-compose-base.yml` and `docker/.env` (`STACK_VERSION`) of the RAGFlow release in use. Stay on the same major as upstream, except `valkey:9` (upstream still on 8; Redis protocol compatible, tested 2026-11-05). RAGFlow mounts `services/20-ragflow/nginx/*.conf`: compare with upstream `docker/nginx/` on every RAGFlow bump.
- **gliner-server:** `gline-rs` is pinned `=1.0.1`, which pins `ort 2.0.0-rc.9`, which needs ONNX Runtime `ORT_VERSION=1.20.0` in `services/15-presidio/Dockerfile`. Change all three together.
- **Node types:** `@types/node` major should match the Node major of `node:lts-slim`.

## 4. Verify after each update

| Component | Command (from the component directory) | Expect |
|---|---|---|
| stagehand | `npm ls zod && npm run build && npm test` | one zod, build ok, `fail 0` |
| presidio frontend | `npm run build && npm run lint` | both exit 0 |
| gliner-server | `docker run --rm -v "$PWD":/w -w /w rust:1 cargo build --release` | `Finished` |
| scripts | `dotnet build scripts/<name>.cs` (repo root) | builds, IL2026/IL3050 warnings are fine |
| any image | `docker compose -f services/<NN-name>/docker-compose.yml build` or `pull` | exit 0 |

Run npm only with an explicit directory (`npm --prefix <dir>` or `cd <dir> &&` in the same command). Running it in the repo root creates a stray `package.json` and `node_modules/`.

## 5. Majors: never bump silently

Majors need release notes, a backup (`00-resticker`) and a manual test. Nextcloud upgrades one major at a time only. Appsmith and RAGFlow migrate their database on start: no downgrade without restoring the backup. Appsmith 2.x (bundled MongoDB 7) starts only from an instance that ran v1.99 successfully.

## 6. Open majors (as of 2026-11-05)

| Component | Current | Available | Blocker or note |
|---|---|---|---|
| `nextcloud` | `stable` (34.0.5) | 35 (`latest`) | floating: `stable` moves to 35 by itself; keep backups current |
| `elasticsearch` (ragflow) | 8.19.23 | 9.x | upstream RAGFlow still on 8 |
| `mysql` (ragflow) | `8.0` | 8.4 LTS | upstream RAGFlow still on 8.0 |
| `zod` (stagehand) | 4.6.6 | 4.6.7 | blocked: stagehand pins 4.6.6 exactly (see section 3) |

Update this table whenever an update is done or skipped.

# PayLink Phase 2 – Oracle Cloud Infrastructure (OCI) Deployment Plan

> **Document Status:** Assessment & Architecture Plan (Stage 1/Pre-Stage 2)
> **Scope:** Evaluation of hosting the full PayLink Phase 2 stack on an existing Oracle Cloud Infrastructure (OCI) Linux server while keeping local Docker Compose development intact.
> **Restrictions Observed:** No server connection, no OCI changes, no server package installation, no modifications to existing Docker/CI files, and no commits or pushes were performed during this assessment.

---

## 1. Current Project Assessment

Inspection of the repository on branch `develop` confirms the following Phase 1 foundation:

- **Application Build ([Dockerfile](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/Dockerfile)):** Multi-stage `node:22-alpine` build generating Prisma Client (`6.19.0`) into `./generated/prisma`, compiling NestJS (`dist/main`), copying `./dist`, `./generated`, and [docker-entrypoint.sh](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docker-entrypoint.sh), running as non-root `USER node`, exposing port `3000`, and running a Node `fetch` `HEALTHCHECK`.
- **Container Startup ([docker-entrypoint.sh](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docker-entrypoint.sh)):** Safely URL-encodes `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB` into `DATABASE_URL` when unset and executes `node dist/main` without running database migrations automatically.
- **Orchestration ([docker-compose.yml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/docker-compose.yml)):** Runs `postgres:17-alpine` (`paylink-postgres`, `postgres_data` named volume, `pg_isready` health check) and `paylink-app` (`depends_on: postgres: condition: service_healthy`). Currently exposes `5432:5432` and `3000:3000` for local convenience.
- **Database & Prisma ([prisma/schema.prisma](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/prisma/schema.prisma), [prisma.config.ts](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/prisma.config.ts)):** PostgreSQL 17 with 21 finalized models (pending Stage 2 migration). Currently `Dockerfile` copies `dist/` and `generated/` to the production stage, not `prisma/migrations/`.
- **CI Pipeline ([.github/workflows/ci.yml](file:///e:/Tarek/Collage/Third%20Year/Advanced%20SW/Assignment/paylink/.github/workflows/ci.yml)):** Runs on every `push` and `pull_request` on `ubuntu-latest` with Node.js `22` (`npm ci`, `npm run build`, `npm run lint`, `npm test`, `npm run test:e2e`). Currently does not build/push Docker images or deploy to OCI.
- **Planned Phase 2 Architecture:** Modular Monolith (NestJS 12) + PostgreSQL 17 + RabbitMQ with Transactional Outbox (`outbox_events`) + Mock Biller servers (ElectroCo, AquaCo, TopUpNet) + async Notifications and Reconciliation processing.

### Key Architectural Integration Findings
1. **Local vs. Production Compose Separation:** Keep the base `docker-compose.yml` working out-of-the-box for teammates' laptops, and introduce a production Compose override (`docker-compose.prod.yml`) for OCI that removes public `5432` / `5672` / `15672` / `3000` bindings and adds Nginx/TLS + GHCR image references.
2. **Explicit Production Migrations:** Because migrations must never run automatically during `app` startup, OCI deployments should run `prisma migrate deploy` as an explicit pre-start step using a dedicated migrator image target or one-off command that includes `prisma/schema.prisma`, `prisma/migrations/`, `prisma.config.ts`, and Prisma CLI.
3. **ARM64 (`aarch64`) Architecture Alignment:** The target OCI instance (`VM.Standard.A1.Flex`) runs on **ARM64 (`aarch64`)**. `node:22-alpine`, `postgres:17-alpine`, `rabbitmq:3-management-alpine`, and `nginx:alpine` all publish official `linux/arm64` images, and `npx prisma generate` on `linux/arm64` generates the `linux-musl-arm64-openssl-3.0.x` query engine binary. GitHub Actions CI/CD must build `linux/arm64` (or multi-arch `linux/amd64,linux/arm64` via Docker Buildx + QEMU, or build directly on an ARM64 runner/host) so images run natively on the OCI instance without emulation overhead.

---

## 2. Proposed Production Architecture on OCI

```text
Internet (HTTPS :443 / HTTP :80 redirect)
   │
   ▼
[ OCI VCN Security List / NSG + Host UFW/iptables ]
   │
   ▼
[ Nginx Reverse Proxy + Certbot (Let's Encrypt TLS) ]  <-- Only public HTTP/HTTPS entry
   │  (Docker internal network: paylink_net)
   ├──► [ paylink-app ] (NestJS 12 API :3000, non-root `node`)
   │       ├──► [ postgres:17-alpine ] (:5432, volume: postgres_data)
   │       ├──► [ rabbitmq:3-management-alpine ] (:5672, volume: rabbitmq_data)
   │       └──► [ paylink-mock-billers ] (ElectroCo / AquaCo / TopUpNet internal HTTP)
   │
   ├──► [ paylink-notifications-worker ] (RabbitMQ consumer -> SMS/Email/Push + retries)
   └──► [ paylink-reconciliation-worker ] (Settlement ingestion & discrepancy matching)
```

### Component Design
- **Reverse Proxy & TLS (`Nginx` + `Certbot`):** Terminates HTTPS (TLS 1.2/1.3) on port `443`, redirects port `80` to `443` (while serving `/.well-known/acme-challenge/` for Let's Encrypt renewals), applies request size limits and edge rate limits, and proxies traffic to `http://paylink-app:3000`.
- **NestJS API (`paylink-app`):** Serves REST API (`/api/v1/*`), OpenAPI (`/docs`), health endpoint, and receives TopUpNet callbacks over internal Docker DNS or HTTPS through Nginx.
- **PostgreSQL 17 (`paylink-postgres`):** Internal-only on `paylink_net` with persistent `postgres_data` named volume. Never published on `0.0.0.0:5432`.
- **RabbitMQ (`paylink-rabbitmq`):** `rabbitmq:3-management-alpine` on `paylink_net` with persistent `rabbitmq_data` volume. Port `5672` stays internal; management port `15672` is never exposed publicly (optionally bound to `127.0.0.1:15672` for SSH tunnel inspection only).
- **Async Workers (`notifications-worker`, `reconciliation-worker`):** Can run either as separate Compose services built from the same codebase (recommended in production for fault/memory isolation) or as in-process NestJS modules during early stages, consuming durable RabbitMQ queues populated by the Transactional Outbox relay.
- **Mock Biller Services (`paylink-mock-billers`):** Internal container simulating ElectroCo (REST JSON v1/v2), AquaCo (SOAP XML), and TopUpNet (async REST + callback to `http://paylink-app:3000/api/v1/callbacks/topupnet`).

---

## 3. Confirmed Server Specifications & Remaining Infrastructure Requirements

### Confirmed OCI Server Specifications
- **Shape:** `VM.Standard.A1.Flex`
- **CPU:** `2 OCPUs`
- **RAM:** `12 GB`
- **Architecture:** `ARM64 / aarch64`
- **OS:** `Ubuntu 24.04 Minimal`
- **Region:** `il-jerusalem-1`
- **Network Bandwidth:** `2 Gbps`
- **Public IP:** Assigned

### Runtime Requirements on This Host
- **Docker Engine & Compose:** Install Docker Engine (ARM64) + Docker Compose v2 plugin (`docker compose`) on Ubuntu 24.04 Minimal.
- **Minimal OS Package Preparation:** Because the OS is *Ubuntu 24.04 Minimal*, verify/install standard utilities needed for operations and backups (`curl`, `ca-certificates`, `gnupg`, `postgresql-client` or containerized `pg_dump`, and `ufw`/`iptables-persistent`).
- **Domain Name (TLS):** A DNS `A` record pointing to the assigned Public IPv4 address is required for Let's Encrypt automated HTTPS certificates (Let's Encrypt does not issue certificates for bare IP addresses).

### Remaining Items Pending Verification
1. **Boot Volume Size & Free Disk Space:** Check `df -h` and `lsblk` on the instance (recommend `>= 30 GB` total / `>= 15–20 GB` free for OS, Docker image layers, PostgreSQL/RabbitMQ volumes, and compressed backups).
2. **Domain Availability:** Confirm whether a domain/subdomain is available for Let's Encrypt HTTPS or whether a dynamic DNS hostname will be used for Stage 7/Demo.

---

## 4. Network and Firewall Requirements

OCI enforces **two** firewall layers (OCI VCN Security List / NSG **and** OS-level `iptables`/`ufw`). Both must be aligned:

| Port / Protocol | Source | Purpose | Publicly Exposed? |
| --- | --- | --- | --- |
| `22/TCP` | Restricted admin / CI IPs | SSH deployment & administration | Restricted only |
| `80/TCP` | `0.0.0.0/0` | Let's Encrypt HTTP-01 challenge + HTTP->HTTPS redirect | Yes (to Nginx) |
| `443/TCP` | `0.0.0.0/0` | HTTPS API & OpenAPI access via Nginx | Yes (to Nginx) |
| `3000/TCP` | Internal Docker network only | Raw NestJS HTTP server | **No** |
| `5432/TCP` | Internal Docker network only | PostgreSQL 17 | **No** |
| `5672/TCP` | Internal Docker network only | RabbitMQ AMQP | **No** |
| `15672/TCP` | `127.0.0.1` (SSH tunnel only) | RabbitMQ Management UI | **No** |
| Mock Biller ports | Internal Docker network only | ElectroCo / AquaCo / TopUpNet mocks | **No** |

- **Outbound Rules:** Allow `443/TCP` (container registry pulls, OS updates, Let's Encrypt ACME) and `53/UDP+TCP` (DNS).
- **OCI Ubuntu `iptables` Note:** Standard OCI Ubuntu images ship with strict `/etc/iptables/rules.v4` rules that drop ports `80`/`443` at the OS level even when the OCI VCN Security List allows them. Host firewall rules must explicitly allow `80/TCP` and `443/TCP`.

---

## 5. Docker Deployment Strategy

- **Local Development Preservation:**
  - `docker-compose.yml` continues to support local development (`localhost:3000`, `localhost:5432`, local builds) with a simple two-command setup (`cp .env.example .env && docker compose up --build`).
- **OCI Production Overlay (`docker-compose.prod.yml`):**
  - Uses pre-built versioned images (`ghcr.io/<owner>/paylink:${IMAGE_TAG}`) rather than building TypeScript/Prisma on the server.
  - Clears public `ports` overrides on `postgres`, `rabbitmq`, `mock-billers`, and `app`, placing `nginx` at the edge on `80:80` and `443:443`.
  - Sets `restart: unless-stopped` and logging limits (`json-file`, `max-size: "10m"`, `max-file: "3"`) on every container to avoid disk exhaustion.
- **Health Checks & Startup Ordering:**
  - `postgres`: `pg_isready -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"`
  - `rabbitmq`: `rabbitmq-diagnostics -q ping`
  - `app`: HTTP health check on `/api/v1/health` (or `/`), `depends_on` `postgres` (`service_healthy`) and `rabbitmq` (`service_healthy`).
  - `workers`: `depends_on` `postgres` and `rabbitmq` (`service_healthy`).
- **Persistent Volumes:**
  - `postgres_data` (`/var/lib/postgresql/data`)
  - `rabbitmq_data` (`/var/lib/rabbitmq`)
  - `certbot_conf` & `certbot_www` (Let's Encrypt certificates & ACME webroot)
  - Never run `docker compose down -v` in automated scripts or manual operations.

---

## 6. CI/CD Deployment Strategy (GitHub Actions -> OCI)

### On Every `push` and `pull_request`
1. `npm ci`
2. `npx prisma generate`
3. `npm run build`
4. `npm run lint`
5. `npm test` and `npm run test:e2e`
6. `npm run test:cov` (enforce `>70%` domain line coverage)
7. `docker build` validation (ensure production image and Prisma runtime build cleanly)

### On Push to `main` (After All Checks Pass)
1. **Build & Push `linux/arm64` Container Image:** Because the OCI host is `VM.Standard.A1.Flex` (`ARM64 / aarch64`) while GitHub-hosted `ubuntu-latest` runners are `amd64` (or `ubuntu-24.04-arm` if available), use `docker/setup-qemu-action` + `docker/setup-buildx-action` + `docker/build-push-action` with `platforms: linux/arm64` (or `linux/amd64,linux/arm64`) and push to GitHub Container Registry (`ghcr.io/<owner>/paylink:<git-sha>` and `:main`) using `GITHUB_TOKEN`. *(Note: building natively on `ubuntu-24.04-arm` or on the OCI host avoids QEMU slowdowns during `npm ci` + `prisma generate`.)*
2. **Authenticate via GitHub Actions Secrets:**
   - Required Secrets (stored only in GitHub Repository/Environment Secrets, never in repo files or logs):
     - `OCI_HOST` (server IP or domain)
     - `OCI_USER` (non-root deploy user, e.g., `paylink-deploy`)
     - `OCI_SSH_KEY` (dedicated ED25519 private key)
     - `OCI_SSH_PORT` (default `22`)
     - `GHCR_READ_TOKEN` (if repository/package is private, for `docker login ghcr.io` on OCI)
3. **Safe Remote Deployment Sequence over SSH:**
   1. Record current running `IMAGE_TAG` into `/opt/paylink/.last_good_tag`.
   2. Run pre-deploy compressed `pg_dump` backup into `/opt/paylink/backups/`.
   3. `docker compose -f docker-compose.yml -f docker-compose.prod.yml pull`
   4. Apply pending Prisma migrations explicitly **before** starting the new app container:
      `docker compose ... run --rm migrator npx prisma migrate deploy`
   5. Recreate updated services cleanly:
      `docker compose ... up -d --wait --remove-orphans`
   6. Verify external HTTPS / local health check (`curl -fsS https://<domain>/api/v1/health`).
4. **Automated / Manual Rollback Procedure:**
   - If step 5 or 6 fails, read `/opt/paylink/.last_good_tag`, update `IMAGE_TAG`, and run `docker compose ... up -d --wait`.
   - Enforce backward-compatible (expand-and-contract) migrations so code rollback works without breaking the schema; if a database rollback is ever required, restore the pre-deploy `pg_dump` snapshot.
   - *(Alternative if SSH port `22` should stay closed to GitHub IPs: install a self-hosted GitHub Actions runner directly on the OCI server under a restricted deploy user.)*

---

## 7. Security Recommendations

1. **Secrets Management:** Store `/opt/paylink/.env` on the OCI host (`chmod 600`, owned by deploy user) with unique, high-entropy values for `POSTGRES_PASSWORD`, `RABBITMQ_DEFAULT_PASS`, `JWT_SECRET`, `ELECTROCO_V2_SECRET`, and `TOPUPNET_CALLBACK_SECRET`. Never commit `.env` or echo secrets in CI/container logs.
2. **SSH & OS Hardening:** Disable root SSH login (`PermitRootLogin no`) and password authentication (`PasswordAuthentication no`); use ED25519 keys, enable `fail2ban` and unattended security upgrades.
3. **Database & Broker Isolation:** Zero public ports for PostgreSQL or RabbitMQ. Use non-default RabbitMQ credentials (not `guest/guest`) and dedicated vhost permissions.
4. **TLS & Edge Hardening:** Enforce HTTPS via Let's Encrypt with automatic renewal cron/container, enable HSTS and security headers in Nginx, and combine Nginx edge rate limiting with NestJS `@nestjs/throttler`.
5. **Container Hardening:** Keep non-root `USER node`, add `security_opt: ["no-new-privileges:true"]`, and avoid mounting Docker socket into application containers.

---

## 8. Backup and Recovery Plan

- **Automated Daily Backups:** Schedule a daily host cron / systemd timer running `docker exec paylink-postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc` to `/opt/paylink/backups/paylink_YYYYMMDD_HHMMSS.dump` (plus pre-deployment snapshots before migrations).
- **Retention & Offsite Copy:** Retain 7 daily + 4 weekly backups locally and sync encrypted backups to an OCI Object Storage bucket (free tier / low-cost archive) so host disk failure does not lose ledger history.
- **Recovery Verification (Drill):** Periodically restore the latest `.dump` file into a temporary test database (`pg_restore`) and validate row counts and `SUM(ledger_entries)` vs `wallets.available_balance` / `held_balance`.
- **RPO / RTO Targets:** Daily automated + pre-deploy backups yield `RPO <= 24h` (and `0` deployment loss), with `RTO < 30 minutes` on container/DB restore.

---

## 9. Estimated Resource Usage

Assuming typical container memory profiles on Alpine Linux:

| Service | Idle / Normal RAM | Peak / Load-Test RAM | CPU Allocation | Disk Usage |
| --- | --- | --- | --- | --- |
| `postgres:17-alpine` | `150–250 MB` | `400–700 MB` | `0.5–1.0 vCPU` | `2–10+ GB` (data + backups) |
| `rabbitmq:3-management-alpine` | `200–300 MB` | `450–600 MB` | `0.25–0.5 vCPU` | `1–2 GB` |
| `paylink-app` (NestJS 12) | `120–200 MB` | `300–450 MB` | `0.5–1.0 vCPU` | `~300 MB` image |
| `notifications-worker` *(if split)* | `80–120 MB` | `150–250 MB` | `0.25 vCPU` | Shared image |
| `reconciliation-worker` *(if split)* | `80–120 MB` | `150–250 MB` | `0.25 vCPU` | Shared image |
| `mock-billers` | `60–100 MB` | `120–200 MB` | `0.1–0.25 vCPU` | `~200 MB` image |
| `nginx` + `certbot` | `30–60 MB` | `80–120 MB` | `0.1 vCPU` | `~100 MB` |
| **OS + Docker Daemon Overhead** | `250–400 MB` | `400–500 MB` | `0.25 vCPU` | `5–10 GB` (OS + image layers) |
| **Estimated Total** | **`~0.97–1.55 GB`** | **`~2.05–3.07 GB`** | **`2+ vCPU`** | **`15–25+ GB`** |

### Sizing Assessment for Confirmed OCI Server (`2 OCPUs / 12 GB RAM / 2 Gbps`)
- **CPU (`2 OCPUs` ARM64):** Comfortably handles NestJS API + workers + PostgreSQL + RabbitMQ + Nginx TLS, including `NFR-02` (`100 req/s` for 1 minute) load testing.
- **RAM (`12 GB`):** Provides **`~9–10 GB` of headroom** above peak full-stack container usage (`~2.05–3.07 GB`), allowing PostgreSQL `shared_buffers` tuning (`1–2 GB`) without OOM risk.
- **Network (`2 Gbps`):** Far exceeds API, RabbitMQ, and mock-biller HTTP/SOAP bandwidth needs.
- **Disk (Pending Verification):** Ensure at least `15–25+ GB` free on the boot/block volume for OS, ARM64 image layers, `postgres_data`, `rabbitmq_data`, and daily `pg_dump` backups.

---

## 10. Risks and Limitations

1. **Pending Storage & Domain Verification:** Boot volume size / free disk space (`df -h`) and domain availability for Let's Encrypt TLS are still pending verification before Stage 7 deployment.
2. **ARM64 Build Time in GitHub Actions:** Standard `ubuntu-latest` runners are `x86_64`, so cross-building `linux/arm64` with QEMU can be slower than native builds; mitigated via Docker layer caching (`type=gha`), native ARM64 GitHub runners (`ubuntu-24.04-arm` if enabled), or building on the OCI host.
3. **Let's Encrypt Domain Requirement:** Automated trusted HTTPS requires a registered domain or dynamic DNS hostname pointing to the OCI public IP. Without a domain, only self-signed TLS or HTTP would work.
4. **OCI Dual-Layer Firewall Gotcha:** Opening ports in the OCI VCN Security List alone fails if Ubuntu 24.04's host `iptables`/`ufw` blocks `80`/`443`.
5. **Prisma Migration Image Gap:** The current `Dockerfile` production stage excludes `prisma/migrations/` and `prisma.config.ts`; Stage 7 must add an explicit `migrator` target or migration execution step before deploying Stage 2+ schemas.
6. **Single-VM Single Point of Failure:** Hosting DB, broker, and API on one VM has no automatic multi-node failover; mitigated via health checks, `restart: unless-stopped`, backups, and keeping mock billers clearly isolated from production payment configuration.
7. **SSH Runner Exposure vs. Self-Hosted Runner:** Opening SSH (`22/TCP`) to GitHub's dynamic runner IP ranges increases SSH surface area (mitigated via key-only auth + `fail2ban`, or avoided entirely via a self-hosted runner on OCI).

---

## 11. Next Steps (Awaiting Stage 7 Execution)

1. Verify boot volume free disk space (`df -h`) and confirm domain/subdomain availability for Let's Encrypt TLS before Stage 7 server setup.
2. Proceed with **Stage 2 – Database and Core Domain** locally first (on the new feature branch), keeping Stage 7 OCI deployment configuration and rollout gated until Stage 7 approval.

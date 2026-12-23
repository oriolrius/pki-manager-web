# PKI Manager - Agent Instructions

`AGENTS.md` files are the single source of agent guidance (Claude Code and Codex both read
them). Do not add `CLAUDE.md` files: Claude Code ignores every `AGENTS.md` when one exists.

PKI Manager is a self-hosted web application to run your own certificate authorities: root CAs,
X.509 issue/renew/revoke, CRLs, an SSH CA, a cert-manager external issuer for Kubernetes and an
optional SCEP gateway. Private keys live in **OpenBao Transit** (the PKI Manager build of OpenBao,
fork branch `pki-manager`, pinned in `openbao/image.env`); metadata in SQLite.

It is a personal project of its author, with no commercial interest. Never write marketing claims
about it: say what it does, how, and what it does not do.

## Where things are

| You need | Read |
|---|---|
| What the product does and does not do (verified) | [docs/features/](docs/features/), [docs/how-it-works.md](docs/how-it-works.md) |
| The top-level folders | [README.md](README.md#repository-layout) |
| Run it from source, the dev stack | [docs/development/setup.md](docs/development/setup.md) |
| Tests, images, CI, releases | [docs/development/testing.md](docs/development/testing.md), [docs/development/ci.md](docs/development/ci.md) |
| Where every document lives, and the rules | [docs/development/documentation.md](docs/development/documentation.md) |
| Internals of a subsystem | [backend/AGENTS.md](backend/AGENTS.md), [frontend/AGENTS.md](frontend/AGENTS.md), [k8s/issuer/AGENTS.md](k8s/issuer/AGENTS.md) |
| Why something is built this way | `backlog/decisions/` |

Read the guide of a subsystem before you work in it: it has verified commands, architecture and
gotchas.

## Related repositories

The author keeps all the repositories of the project side by side in one group folder, so
`../<name>` from this repository is the sibling checkout:

| Folder | What it is |
|---|---|
| `pki-manager-web` | this repository: backend, frontend, Kubernetes issuer, SCEP gateway, website |
| `../pki-manager-cli` | Python CLI (`pki`), generated from the REST OpenAPI spec ([oriolrius/pki-manager-cli](https://github.com/oriolrius/pki-manager-cli)) |
| `../pki-manager-ansible` | Ansible collection `oriolrius.pki_manager` ([oriolrius/pki-manager-ansible](https://github.com/oriolrius/pki-manager-ansible)) |
| `../skill-pki-manager` | Claude Code skill that drives the API; `../pki-manager-skill` is an older copy |
| `../k5-stack-pki`, `../k5-stack-pki-site` | the author's private deploy stacks (the app and the website) |

A change to the REST API or its Zod schemas can break the CLI and the Ansible collection. Check
them when you change an endpoint. A sibling folder can be absent: then skip it.

## Code navigation (CodeGraph)

This repository and the CLI and Ansible siblings have a local CodeGraph index in `.codegraph/`
(git-ignored, one per checkout). It covers TypeScript, the Go issuer and the Python files.

- Use the `codegraph_*` tools for structure (definitions, callers, impact, flows). Use grep only
  for literal text. For a sibling, pass its path as `projectPath`.
- The MCP server updates the index when files change. After a branch switch, a pull or a merge,
  run `just codegraph` (it syncs this repository and the indexed siblings).
- A T3 worktree (`~/.t3/worktrees/...`) has no index. Run `codegraph init .` in it if you need
  one, or use the native tools there.

## Documentation rules: one source of truth

- One topic has one document. Search before you write. Change the document that exists and link to it.
- Documentation lives under `docs/`, and its path is its URL on the site. Never add a Markdown
  guide at the repository root or in a code folder. Never write prose in `site/`.
- Decisions go to `backlog/decisions/` and specifications to `backlog/docs/`, with the Backlog.md
  CLI. The site publishes them as history.
- The site build fails when a Markdown file has no declared home (`site/docs.config.mjs`).
- Write only what you ran or read in the code. English only. Diagrams are PlantUML
  (`docs/diagrams/`), never ASCII art.
- The full rules: [docs/development/documentation.md](docs/development/documentation.md).

## Backlog.md CLI — Task Management

**Golden rule: NEVER edit task files directly — always use the `backlog` CLI.**
(The full Backlog.md guidelines are at the end of this file, between the `BACKLOG.MD GUIDELINES` markers — that block is auto-generated, leave it to the CLI.)

```bash
backlog task <id> --plain                              # view (--plain = AI output)
backlog task list --plain                              # list
backlog search "kw" --plain                            # search
backlog task create "Title" -d "Desc" --ac "Criterion"
backlog task edit <id> -s "In Progress" -a @myself     # start
backlog task edit <id> --plan $'1. Step\n2. Step'      # plan (ANSI-C quoting for newlines)
backlog task edit <id> --check-ac 1                    # tick an AC
backlog task edit <id> --notes "PR description" -s Done # finish
```

Workflow: start → `--plan` → implement + `--check-ac <i>` → `--notes` → `-s Done`.
ACs must be **outcome-oriented and testable** ("User can log in"), not implementation steps.

| Action | Flag |
|---|---|
| Add / check / remove AC | `--ac "..."` / `--check-ac <i>` / `--remove-ac <i>` |
| Title / desc / status / assignee | `-t` / `-d` / `-s` / `-a` |
| Labels | `-l a,b` |

## Architecture

- The web UI (React SPA) calls the backend over tRPC with the OIDC bearer token.
- The backend (Fastify) has four API surfaces: `/trpc` (typed, internal to the web UI), `/api/v1`
  (REST, Swagger at `/api/docs`), `/api/v1/external` (integration tokens: Kubernetes issuer, SCEP
  gateway, scripts) and `/api/v1/external/ssh` (SSH fleet tokens).
- `services/` hold the logic. Both APIs delegate to them: crypto (node-forge, plus the local
  X.509 builder in `crypto/`), OpenBao Transit (`openbao/`: HTTPS clients for the X.509, SSH CA and
  SCEP RA keys), SQLite (Drizzle). The backend builds certificates and SSH certificates and
  Transit signs certificates and CRLs with the CA key. decision-018 explains the cutover from Cosmian KMS, decision-019 how the fork follows upstream.
- `k8s/issuer` (Go) sends each CSR to `POST /api/v1/external/sign`. One integration token is bound
  to one CA.
- **OIDC is optional**: with no `OIDC_ISSUER`/`OIDC_AUDIENCE`, the management API has no login.
  The external API still needs its token, and the SSH CA operations need
  `ALLOW_UNAUTHENTICATED_SSH_CA=true`.

**SSH Zones** (decision-017): a generic `zones` table makes the SSH manager multi-tenant —
`ssh_cas/hosts/identities/principals/fleet_tokens` carry a `zone_id` and a host trusts only
its own zone's user CAs. Zone resolution is **fail-closed** (`resolveZone`): implicit while
one zone exists, an error once several do. Single-zone installs are unchanged. See
[docs/ssh/zones.md](docs/ssh/zones.md).

## Tech Stack

| Area | Stack |
|---|---|
| Backend | Fastify 5 · tRPC v11 · Drizzle + better-sqlite3 · Zod · node-forge · jose · Vitest |
| Frontend | React 19 · TanStack Router/Query · tRPC client · Tailwind 4 · Vite 8 · Vitest+RTL |
| Issuer | Go 1.26.11 · controller-runtime 0.24 · cert-manager 1.21 · Helm |
| Website | Astro · Starlight, in `site/` (content comes from `docs/` and `backlog/`) |
| Tooling | just · pnpm workspaces (Node 22 LTS, `.nvmrc`; pnpm ≥9) · Commitizen conventional commits |

## Commands

`just` is the entry point. Run `just` to list every recipe.

| Command | Action |
|---|---|
| `just setup` | install dependencies, create the `.env` files, migrate the dev database |
| `just dev` | **restart** the dev stack: stop this repository's old processes, start KMS and Keycloak, then **mprocs** (`backend` + `frontend`) in the tmux session `dev-pki-manager`, and the Backlog.md web UI in `backlog-pki-manager`. It works without a TTY |
| `just backlog` | **restart** only the Backlog.md web UI, on `0.0.0.0:52082` (Backlog on `127.0.0.1:52083` + a socat relay); never touches another project's board |
| `just status` / `just logs [proc]` | session, ports and screen / last lines of a process log |
| `just stop` / `just down` | stop the processes / also the KMS and Keycloak containers |
| `just test` / `typecheck` / `lint` / `build` | both workspaces (`pnpm -r`) |
| `just site-build` | build the website and check its links |
| `just codegraph` | sync the CodeGraph index of this checkout and of the indexed siblings (makes it when absent) |
| `just demo up\|down\|shots` | demo stack for the screenshots and the API examples of the docs |

**Never launch bare `mprocs`.** After `just dev`, the web UI is at http://localhost:52080 (login
`admin`/`admin`, OIDC is on by default) and the API at http://localhost:52081. Use `localhost`,
never another host name: OIDC login needs a secure context (see [frontend/AGENTS.md](frontend/AGENTS.md)).
Per-workspace commands (DB migrations, ports, build modes) are in the subsystem guides. The Go
issuer uses `make` from `k8s/issuer/`.

## Conventions

- **New endpoint**: Zod schema → `services/*` method → expose via a tRPC procedure and/or
  REST route (both delegate to the service).
- **New frontend route**: add `frontend/src/routes/<name>.tsx`; the router plugin
  regenerates `routeTree.gen.ts`.
- **DB change**: edit `backend/src/db/schema.ts` → `pnpm db:generate && pnpm db:migrate`.
- Write an `audit_log` row for every state-changing operation (success and failure).
- Never persist private keys outside OpenBao — the DB stores only key references. SSH CA and SCEP
  RA keys are non-exportable; X.509 keys leave OpenBao only through the audited export formats.
- Run each workspace's `typecheck`, not just `build`: the frontend `build:docker` is relaxed
  (`strict: false`), so a green Docker build is not a clean typecheck.

## Certificate Fields

- **Types:** `server`, `client`, `dual`, `email`, `code_signing`
- **Required subject:** CN, O, C (2-letter). **Optional:** OU, ST, L.
- **SANs:** DNS, IP, email.

<!-- BACKLOG.MD GUIDELINES START -->
<!-- backlog.md-instructions-version: 2.0.0 -->
## Backlog.md

This project uses Backlog.md for tasks (plans, acceptance criteria, Q&A), drafts, milestones, docs and project decisions.

- `backlog agent-instructions` — Start here for Backlog work.
- `backlog <command> --help` — Commands and options (record changes via CLI only).
<!-- BACKLOG.MD GUIDELINES END -->

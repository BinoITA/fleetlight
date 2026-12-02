# Guide for contributors and coding agents

Fleetlight is a pnpm monorepo: an agent per machine, a dashboard, shared types, and a demo.

## Commands

```bash
pnpm install                          # also builds packages/shared
pnpm typecheck                        # all packages
pnpm build                            # shared, then the dashboard (next build + standalone postbuild)
pnpm dev                              # dashboard and agent; see README "Development" for the env they need
pnpm demo                             # built dashboard + four fake machines, password "demo"
pnpm demo --machines 25               # a larger simulated fleet (1 to 40 machines)

pnpm --filter agent test
pnpm --filter dashboard test
pnpm --filter demo test
REQUIRE_LIVE=1 pnpm --filter dashboard test   # live front-server tests; needs pnpm build first
bash scripts/test-install.sh                  # installer, dry-run mode
shellcheck install.sh scripts/test-install.sh
```

Run `typecheck` and the tests for every package you touched before you finish. Run `pnpm build` if you changed anything in the dashboard.

## Layout

- `packages/shared/src`: Zod schemas and types. Rebuild with `pnpm --filter shared build` after changing them (`postinstall` does it too).
- `packages/agent/src`: `app.ts` (routes), `auth.ts`, `proxy.ts`, `metrics/`, `backends/` (model server detection), `services/`, `incidents/`.
- `packages/dashboard/src`: `app/` (pages and route handlers, `v1/` is the gateway, `api/mcp` the MCP server), `lib/` (database, auth, alerts, incidents, routing), `components/`, `middleware.ts`.
- `packages/dashboard/server.mjs` and `bodyCaps.mjs`: the front server. Production entry point.
- `packages/dashboard/src/components/charts/`: vendored chart code with local patches; see its `README.md`.
- `packages/demo/src`: the demo launcher and the simulated agents.
- `install.sh`, `installer/`, `scripts/`: installer, templates and helper scripts.

## Conventions

- **SQLite migrations are additive.** Add tables with `CREATE TABLE IF NOT EXISTS` and columns with a guarded `ALTER TABLE ... ADD COLUMN` in `lib/db.ts`. Never drop or rewrite a column; old databases must open unchanged.
- **Call agents only through `agentFetch`** (`lib/agents.ts`). It adds the agent token and resolves the address; pass your own `signal` for a timeout. Do not build agent URLs or `fetch` agents directly.
- **Keep the front-server caps.** New routes that take large bodies need an entry in `bodyCaps.mjs` and a test. The default is 1 MB. Do not raise caps casually: the 64 MB in-flight budget bounds memory.
- **Default deny.** New routes are covered by `middleware.ts`. Do not add open paths. Agent ingest routes check the agent token in the route.
- **Secrets.** Never log or return them. Mask them in API responses and keep them out of git (`.env*` and `*.db*` are ignored). Prefer stdin or files for secrets; the installer's `--token` flag exists for convenience (`--token -` reads stdin).
- **Agent actions stay narrow.** Start, stop and restart of known services, and the incident recipes. Do not add a way to run arbitrary commands.
- **Pin `next` at 14.2.35.** The front server depends on its internals. Changing the version means rechecking `server.mjs` and updating `REQUIRED_NEXT_VERSION`.
- **Branding.** Names, colours and the MCP prefix come from `lib/brand.ts` (`getBrand()` on the server, `useBrand()` in client components). Do not hard-code a product name in UI text.
- **Shell scripts** must pass `shellcheck` and work on macOS (bash 3.2) and Linux.
- **Docs.** Plain, specific language. Examples use synthetic hosts (`gpu-box-1`, `mac-studio`, `edge-node`) and documentation IP ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) or `10.0.0.0/24`. Every command in the docs must run as written.

## Tests

Vitest in each package. Dashboard tests live next to the code in `__tests__` folders. Live tests (`REQUIRE_LIVE=1`) start the built front server and check the caps, the budget and the version pin; they fail if the build is missing. Installer tests never register real services: they use `FLEETLIGHT_DRY_RUN=1` and a temporary `HOME`. Never run `./install.sh` for real from a test or an automated agent.

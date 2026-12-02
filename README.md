# Fleetlight

Fleetlight monitors the AI model servers that run on your own machines, NVIDIA GPU boxes and Macs. A small agent on each machine reports CPU, memory, GPU or unified-memory use, and the model servers it finds. One dashboard shows the whole fleet, raises alerts, proposes fixes for common failures, and exposes an OpenAI-compatible gateway and an MCP server in front of the models.

It is white-label: name, logo, colours and MCP name come from a `brand.json` file.

> **About this repository:** Fleetlight is an edited public copy of my main version, which stays private. All company information has been removed: names, hostnames, network addresses, the real model lineup and incident history. Every machine, user, address and workload in the demo, docs and tests is synthetic.

![Fleet overview](docs/screenshots/overview.png)

| Machine detail | Incidents | Analytics |
| --- | --- | --- |
| ![Machine detail](docs/screenshots/machine.png) | ![Incidents](docs/screenshots/incidents.png) | ![Analytics](docs/screenshots/analytics.png) |

With 25 machines (`pnpm demo --machines 25`), the Overview switches to a list of machines that need attention and compact tiles by site:

![Overview of a 25-machine fleet](docs/screenshots/overview-large.png)

## Quick start

You need Node 22 or later and pnpm 10.26 or later (`corepack enable` provides it on Node 22–24; otherwise run `npm i -g pnpm`).

```bash
pnpm install
pnpm demo
```

`pnpm demo` builds the dashboard if needed and starts it on `127.0.0.1:3030` with four simulated machines. Sign in with the password `demo`. The command also prints a demo API key, valid until you stop the demo. One machine, `old-box`, goes offline after about a minute so you can see an alert fire.

Options: `pnpm demo --machines 25` simulates a larger fleet (1 to 40 machines; the default is 4), `pnpm demo --port 3040` uses another port, and `pnpm demo --rebuild` forces a build. With more than six machines the Overview and the sidebar switch to their compact large-fleet views.

## Install

The installer runs from a checkout of this repository. `./install.sh --help` lists every option.

### Dashboard

```bash
./install.sh dashboard --public-url http://dashboard.local:3030
```

The first run asks for the admin password and prints the API key once. Save it. Running the command again updates the code and keeps your settings and secrets.

| Flag | Meaning |
| --- | --- |
| `--port 3030` | Port to listen on. |
| `--listen 127.0.0.1` or `0.0.0.0` | Address to bind. The default is this machine only. |
| `--public-url URL` | The address you open in a browser. Used in alert links and the Origin check. |
| `--brand FILE` | A `brand.json` to install. |
| `--system` | Linux only: a system service instead of a user service (uses sudo, runs as you). |

### Agent

On the dashboard host, print the command for a machine:

```bash
./install.sh print-agent-token gpu-box-1 --dashboard http://dashboard.local:3030
```

Run the printed command on that machine. To keep the token out of your shell history, pipe it in:

```bash
printf '%s' "$AGENT_TOKEN" | ./install.sh agent --dashboard http://dashboard.local:3030 --id gpu-box-1 --token -
```

With no `--token`, the installer prompts for it. Other flags: `--name`, `--site` (a tag to group machines), `--port 3001`, `--bind IP`, `--system`.

### Other installer commands

```bash
./install.sh status                # service state and health
./install.sh reset-password        # new admin password; signs everyone out
./install.sh rotate-api-key        # new API key, printed once
./install.sh uninstall agent       # or: dashboard; add --purge to delete settings and data
```

Where things go:

| | macOS | Linux |
| --- | --- | --- |
| Service | LaunchAgent `dev.fleetlight.<role>` | systemd user service `fleetlight-<role>.service` (lingering enabled), or a system service with `--system` |
| Files | `~/Library/Application Support/Fleetlight` | per user, or `/opt/fleetlight`, `/etc/fleetlight`, `/var/lib/fleetlight` with `--system` |
| Logs | `~/Library/Logs/Fleetlight` | journald |

### Docker (dashboard only)

The agent runs natively because it needs to see the host's GPUs, processes and services.

```bash
cp dashboard.env.example dashboard.env      # fill in the four secrets, see the comments in the file
chmod 600 dashboard.env
docker compose up -d --build
```

The container listens on port 3030, stores its database in the `fleetlight-data` volume, runs as a non-root user and has a health check. The compose file publishes the port on `127.0.0.1` only. Secrets come from `dashboard.env` at run time; nothing is baked into the image. To print an agent token on the Docker host:

```bash
node scripts/print-agent-token.mjs gpu-box-1 --env-file dashboard.env
```

## Configuration

### Dashboard environment

The installer and `dashboard.env` set these for you. The dashboard refuses to start without the four required secrets.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADMIN_PASSWORD_HASH` | required | scrypt hash of the admin password. Make one with `node scripts/hash-password.mjs`. |
| `SESSION_SECRET` | required | Signs session cookies. At least 32 characters. |
| `FLEET_SECRET` | required | Derives per-machine agent tokens. At least 32 characters. |
| `API_KEY` | required | Bearer key for `/v1` and `/api/mcp`. At least 32 characters. |
| `HOST` | `127.0.0.1` | Bind address. |
| `PORT` | `3030` | Port. |
| `DB_PATH` | `fleetlight.db` in the start directory | SQLite file. |
| `PUBLIC_URL` | unset | The address you open in a browser. Used in alert links, the login redirect and the allowed Origin. Set it behind a reverse proxy. |
| `BRAND_CONFIG` | `brand.json` next to the database | Path to the brand file. |
| `DEMO_MODE` | unset | Only shows a hint on the login page. |

Generate a secret with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.

### Agent environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `DASHBOARD_URL` | required | Where to push metrics. |
| `MACHINE_ID` | required | Stable id, for example `gpu-box-1`. |
| `AGENT_TOKEN` | required | At least 32 characters. Print it with `./install.sh print-agent-token`. |
| `MACHINE_NAME` | host name | Display name. |
| `MACHINE_SITE` | unset | Free-text tag (letters, digits, spaces, `.` `_` `-`, up to 32) that groups machines. |
| `AGENT_PORT` | `3001` | Port the dashboard calls back on. |
| `AGENT_BIND_HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` if the dashboard reaches the agent through a tunnel or runs on the same host. |
| `AGENT_ADVERTISE_IP` | auto | The management address the agent registers with the dashboard. Set it on a host with several interfaces when the automatic pick (`wg0`, `tailscale0`, `en0`, `eth0`, then any other) is wrong. |
| `AGENT_VPN_IP` | auto | The VPN address shown in the Machines list and handed to MCP clients. The automatic pick tries `wg0`, `tailscale0`, then a `utun*` address in `10.0.0.0/8`, `172.16.0.0/12` or `100.64.0.0/10`. |
| `PUSH_INTERVAL` | `5000` | How often the agent pushes metrics, in milliseconds. |
| `MODEL_SCAN_DIRS` | see below | Extra directories to scan for model files, comma-separated. |
| `FLEETLIGHT_AGENT_CONFIG` | `~/.config/fleetlight/agent.json` | A JSON file that can hold `agentToken`, `dashboardUrl` and `machineId`, plus incident settings such as `incidentFixes` (the playbooks whose fixes are enabled; none by default) and `probeExcludePorts`. |

The disk scan covers `~/models`, `~/.cache/huggingface`, `~/.ollama/models` and `~/.lmstudio/models` by default.

### Branding

Point `BRAND_CONFIG` at a JSON file, or pass `--brand FILE` to the installer. [`examples/brand.json`](examples/brand.json) shows every field.

| Field | Meaning |
| --- | --- |
| `name`, `shortName`, `tagline`, `description` | Text shown in the app and the browser tab. |
| `logo`, `favicon` | File paths, relative to the brand file. SVG, PNG, ICO, JPG or WebP, up to 1 MB. |
| `accent`, `accentLight` | Hex colours. |
| `slack` | `username`, `prefix` and `iconUrl` for alert messages. |
| `mcpName` | MCP server name and tool prefix. Letters, digits, `-` and `_`. Default `fleetlight`. |
| `copyright` | A line in the sidebar footer. |

The file is read once at start, so restart the dashboard after editing it. If any field is invalid, the whole file is ignored, the defaults apply, and the log names the field.

## Features

- **Fleet view.** Overview, machines, models, services, processes and an event log. Machines can be grouped by site.
- **Large fleets.** Stays readable with dozens of machines: attention list, site tiles, sortable machine table.
- **Hardware metrics.** CPU and memory everywhere, NVIDIA GPU metrics through `nvidia-smi`, Apple unified memory on Macs. Seven days of history.
- **Model server detection.** Ollama, vLLM, llama.cpp, LM Studio, llama-swap, MLX, TGI and any OpenAI-compatible server, plus a scan of model files on disk.
- **Gateway.** `/v1/models`, `/v1/chat/completions` (streaming included) and `/v1/embeddings`, routed to the host that serves the model. Model aliases keep client configs stable across swaps. Every request is logged for the Analytics page.
- **LiteLLM.** Register LiteLLM gateways and see their status next to your own hosts.
- **Docker views.** Containers, images and logs per machine.
- **Alerts.** Rules for CPU, GPU, GPU temperature, RAM, disk, offline machines, missing endpoints, LiteLLM gateways and incidents, sent to a Slack or Discord webhook.
- **Incident playbooks.** The agent detects crash loops, services that are enabled but dead, ports held by another process, and stale pm2 sessions. Each incident lists fixes. A fix runs only after a person confirms it.
- **Analytics.** Hardware history, gateway requests, latency percentiles and benchmarks.
- **MCP server.** Lets an MCP client list models, chat, embed, read fleet status and ask for a model recommendation.

## API and MCP

The gateway and the MCP server use the API key as a Bearer token. The key is the `API_KEY` setting, or the one the installer printed.

```bash
curl -s http://dashboard.local:3030/v1/models \
  -H "Authorization: Bearer $API_KEY"
```

With the OpenAI Python SDK:

```python
from openai import OpenAI

client = OpenAI(base_url="http://dashboard.local:3030/v1", api_key="<API_KEY>")
reply = client.chat.completions.create(
    model="<model id from /v1/models>",
    messages=[{"role": "user", "content": "Say hi."}],
)
print(reply.choices[0].message.content)
```

Add the MCP server to Claude Code (use your `mcpName` in place of `fleetlight` if you changed it):

```bash
claude mcp add --transport http fleetlight http://dashboard.local:3030/api/mcp \
  --header "Authorization: Bearer <API_KEY>"
```

Tools are named `<mcpName>.<tool>`: `list_models`, `chat`, `embeddings`, `fleet_status` and `recommend_model`.

Two details for HTTP clients. Requests with a body must send `Content-Length`; chunked uploads get `411`. Body limits are 8 MB for agent metrics, 25 MB for `/v1` and 1 MB elsewhere. `GET /api/health` returns `{status, version}` without authentication; `/api/health/details` needs a session.

## Security

- One admin password (scrypt), a signed `HttpOnly`, `SameSite=Strict` session cookie, and login rate limits.
- Each agent has its own token derived from `FLEET_SECRET`. Blocking a machine revokes it.
- A default-deny middleware guards every route; `/v1` and MCP need the API key.
- The agent proxy reaches only detected model ports and `/v1/` paths, and agent actions are limited to start, stop and restart.
- Traffic between machines is plain HTTP. Put it behind a VPN such as WireGuard or Tailscale, or a TLS reverse proxy such as Caddy.

[SECURITY.md](SECURITY.md) has the threat model, the hardening done, the known limits and how to report a vulnerability.

## Limitations

- Real launchd and systemd registration is not yet tested. The installer is tested through dry runs (`FLEETLIGHT_DRY_RUN=1` with a temporary `HOME`) and by running the generated wrappers by hand.
- On re-install, lines you added to the env file by hand are kept only if they are simple `KEY=value` lines. Indented, `export` and multi-line entries are dropped.
- One admin account, no roles.
- LiteLLM gateway keys are stored in plain text in SQLite.
- Machine-to-machine traffic is not encrypted by Fleetlight itself.
- Next.js is pinned to exactly 14.2.35. The front server refuses to start on another version.
- The "Known limits" section of [SECURITY.md](SECURITY.md) covers rate limiting, logout and the request-memory budget.

## Development

```bash
pnpm install          # also builds the shared package
pnpm typecheck
pnpm build
```

To run the dashboard and one agent from source, create `packages/dashboard/.env.local`:

```bash
node scripts/hash-password.mjs      # prints ADMIN_PASSWORD_HASH; type a password
# then add to packages/dashboard/.env.local:
#   ADMIN_PASSWORD_HASH='<hash>'    (keep the quotes)
#   SESSION_SECRET=<32+ random characters>
#   FLEET_SECRET=<32+ random characters>
#   API_KEY=<32+ random characters>
node scripts/print-agent-token.mjs dev-machine --env-file packages/dashboard/.env.local
AGENT_TOKEN=<that token> DASHBOARD_URL=http://127.0.0.1:3030 MACHINE_ID=dev-machine pnpm dev
```

`pnpm dev:dashboard` and `pnpm dev:agent` start each part alone.

Tests:

```bash
pnpm --filter agent test
pnpm --filter dashboard test
pnpm --filter demo test
REQUIRE_LIVE=1 pnpm --filter dashboard test   # live front-server tests; run pnpm build first
bash scripts/test-install.sh                  # installer, in dry-run mode
```

`pnpm --filter agent bundle` builds a single-file agent at `packages/agent/dist/agent.mjs`. In production the dashboard starts with `pnpm --filter dashboard start`. See [ARCHITECTURE.md](ARCHITECTURE.md) for how the parts fit together and [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute.

## Licence

MIT. See [LICENSE](LICENSE). Third-party code is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

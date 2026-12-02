# Security

## Threat model

Fleetlight is meant for a private network that you control: a LAN, a VPN, or a public address behind a TLS reverse proxy. It assumes:

- **Trusted:** the operator, the dashboard host, and the machines that run agents.
- **Not trusted:** anything else that can reach the dashboard or an agent port, including other devices on the same network and web pages open in the operator's browser.

The things worth protecting are the admin session, the API key (which spends GPU time), the per-machine agent tokens (which allow actions on a machine), the sudo passwords you type for actions that need them, and stored credentials for LiteLLM gateways and webhooks.

## Authentication design

- **Admin.** One password, stored as a scrypt hash. Login sets a signed session cookie: `HttpOnly`, `SameSite=Strict`, valid for 7 days. Login is rate limited to 5 attempts a minute per client IP and 30 a minute overall.
- **Agents.** Each machine has a token, `HMAC-SHA256(FLEET_SECRET, "agent:" + id)`, sent in `X-Agent-Token` in both directions: agent to dashboard on registration and pushes, and dashboard to agent on every call. A leaked token works for one machine only. Block the machine in the dashboard to revoke it, or rotate `FLEET_SECRET` to revoke all.
- **API key.** A Bearer key for `/v1` and `/api/mcp`. It does not open the dashboard UI or any other API.
- **Default deny.** Middleware rejects any request that does not match an explicit rule. Cookie-authenticated writes must carry an `Origin` that matches the dashboard's host or `PUBLIC_URL`. Responses carry security headers.
- **Front server.** Enforces body-size caps and a 64 MB in-flight budget before Next reads a byte (see [ARCHITECTURE.md](ARCHITECTURE.md)).
- **Agent.** No CORS. 1 MB request bodies (25 MB on the model proxy). The proxy reaches only ports of detected model servers and only paths under `/v1/`. Actions are limited to start, stop and restart of known services.
- **Data handling.** Process arguments are redacted before they are stored or shown. The Slack/Discord webhook URL is masked in API responses. Database files are created with mode `0600`.

## Hardening done before release

1. **Agent registration.** Registration used to trust any caller, so a machine on the network could claim another's id. Registration and pushes now need the per-machine token.
2. **Docker `run`.** The dashboard could start containers with arbitrary flags. The feature is removed. Docker is read-only: containers, images and logs.
3. **Shell commands from the UI.** The ability to run arbitrary shell commands on a machine from the dashboard is removed. Agent actions are limited to start, stop and restart of known services, and incident fixes are fixed recipes run after a person confirms.
4. **Agent proxy.** The agent proxy could reach any local port and path. It now reaches only ports of detected model servers and paths under `/v1/`.
5. **Secrets in plain GETs.** API responses returned the webhook URL and similar secrets. They are masked now.
6. **Unbounded request bodies.** Next 14 buffers every request body in middleware before any check can run. The front server now enforces per-route caps and a total in-flight budget from the request head, and was hardened against pipelined requests leaking bodies into Next and against stalled pipelines.

## Known limits

- **Plain HTTP between machines.** Agents and the dashboard talk over HTTP, so tokens and metrics are visible to anyone who can sniff the network. So are sudo passwords: one you type for an action goes from the browser to the dashboard and on to the agent. The dashboard never stores or logs it, but the browser keeps it in memory for that machine until you log out or reload the page. Use a VPN (WireGuard, Tailscale) or a TLS reverse proxy such as Caddy.
- **LiteLLM keys in plain text.** Gateway keys you register are stored unencrypted in SQLite. Protect the database file and the host.
- **Single admin.** One shared password, no roles, no per-user audit.
- **Login rate limit and proxies.** The per-IP limit trusts forwarded headers such as `X-Forwarded-For`, which a client can forge. Without a proxy, all clients share one bucket, so a few failed attempts can lock everyone out for a minute. The global cap of 30 attempts a minute is the real ceiling on guessing.
- **Logout does not revoke.** A session cookie stays valid after logout until it expires or `SESSION_SECRET` changes. `./install.sh reset-password` rotates it and signs everyone out.
- **The 64 MB budget trades memory for availability.** A slow upload can hold part of it for up to 60 seconds. A client that stops reading can hold part for about 35 seconds before the connection is cut. A very slow reader (below roughly 30 KB/s on one large response) may be cut. Long authenticated `/v1` streams hold their share until they finish. Pipelined requests that have bodies get `503`.
- **Resets instead of status codes.** A client that streams a body without waiting for the response may see a connection reset instead of `413`, `411` or `503`.
- **Noisy logs.** Next logs a stack trace when an upload is aborted.
- **Installer.** On re-install, hand-added env-file lines are kept only if they are simple `KEY=value` lines. Real launchd and systemd registration has been tested only through dry runs.

## Reporting a vulnerability

Open a private security advisory on this repository (the Security tab, "Report a vulnerability"). Please do not open a public issue for a vulnerability. Include the version (`GET /api/health`), what you did, and what you saw. 

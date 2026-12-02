# Contributing

Issues and pull requests are welcome.

## Set up

You need Node 22 or later and pnpm 10.26 or later (`corepack enable` provides it on Node 22–24; otherwise run `npm i -g pnpm`).

```bash
pnpm install
pnpm demo        # a quick way to see the dashboard with fake data
```

[README.md](README.md#development) explains how to run the dashboard and an agent from source. [ARCHITECTURE.md](ARCHITECTURE.md) explains how the packages fit together. [AGENTS.md](AGENTS.md) lists the conventions in detail.

## Before you open a pull request

Run the checks CI runs:

```bash
pnpm typecheck
pnpm --filter agent test
pnpm --filter demo test
pnpm --filter dashboard test
pnpm build
REQUIRE_LIVE=1 pnpm --filter dashboard test
bash scripts/test-install.sh
```

Add a test for behaviour you change. Keep a pull request to one change. Describe what changed and why in the description.

## Security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).

## Licence

By contributing you agree that your work is released under the [MIT licence](LICENSE).

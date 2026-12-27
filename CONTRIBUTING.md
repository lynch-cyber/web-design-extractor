# Contributing

Thanks for helping build Web Design Extractor. The product brief is
[`docs/CODING-AGENT-BRIEF.md`](docs/CODING-AGENT-BRIEF.md); current
honest status is
[`docs/IMPLEMENTATION-STATUS.md`](docs/IMPLEMENTATION-STATUS.md).

## Setup

Requirements: Node.js 22+.

```bash
npm ci
npx playwright install chromium   # browser for extraction/tests
```

Integration tests boot their own embedded PostgreSQL + Valkey and a
local fixture site — no Docker or external services needed
(`TEST_DATABASE_URL` / `TEST_REDIS_URL` can override).

## Before opening a PR

```bash
npm run format        # Prettier (docs/CODING-AGENT-BRIEF.md excluded)
npm run typecheck
npm test
npm run build
npm run smoke         # real-process end-to-end against the fixture
```

CI runs the same checks plus a Docker image build and
`docker compose config` validation.

## Ground rules

- **Security is a release blocker.** This service fetches
  user-supplied URLs. Never weaken the SSRF guard
  (`src/security/url-policy.ts`), never add `--no-sandbox` to browser
  launches, and never enable `ALLOW_PRIVATE_TARGETS` outside local
  fixture tests. Read [`docs/SECURITY.md`](docs/SECURITY.md).
- **Honest status.** Do not document or claim features that do not
  run. Update `docs/IMPLEMENTATION-STATUS.md` in the same PR that
  changes what is implemented.
- **Migrations are forward-only.** Never edit an applied migration in
  `db/migrations/`; add a new numbered one.
- **Tests use deterministic fixtures.** No test may depend on
  scraping a public website.
- **Secrets never land in the repo.** `.env` is gitignored; API keys
  are shown once by the admin CLI and stored only as hashes.
- Keep the Playwright package version and the Dockerfile base image
  tag in lockstep.

## License

MIT — see [`LICENSE`](LICENSE). Contributions are accepted under the
same license.

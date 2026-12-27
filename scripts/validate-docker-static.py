#!/usr/bin/env python3
"""Static validation for Tahap D (no Docker on this machine).

Parses compose/CI/openapi YAML and cross-checks env/port/healthcheck/
command consistency between docker-compose.yml, Dockerfile,
src/config.ts, .env.example and package.json. This does NOT prove the
image builds or runs; it proves the authored files agree with each
other and with the code.
"""
import json
import pathlib
import re
import sys

import yaml

ROOT = pathlib.Path.home() / "workspace/web-design-extractor"
fails = []
oks = 0


def check(cond, label):
    global oks
    if cond:
        oks += 1
        print(f"  ok: {label}")
    else:
        fails.append(label)
        print(f"  FAIL: {label}")


compose = yaml.safe_load((ROOT / "docker-compose.yml").read_text())
ci = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())
openapi = yaml.safe_load((ROOT / "openapi.yaml").read_text())
dockerfile = (ROOT / "Dockerfile").read_text()
config_ts = (ROOT / "src/config.ts").read_text()
env_example = (ROOT / ".env.example").read_text()
pkg = json.loads((ROOT / "package.json").read_text())

print("== YAML parse ==")
check(isinstance(compose, dict), "docker-compose.yml parses")
check(isinstance(ci, dict) and "jobs" in ci, ".github/workflows/ci.yml parses")
check(openapi["info"]["version"] == pkg["version"] == "0.7.0",
      "openapi version == package.json version == 0.7.0")

print("== Playwright pin alignment ==")
pw_pkg = pkg["dependencies"]["playwright"]
check(re.fullmatch(r"\d+\.\d+\.\d+", pw_pkg) is not None,
      f"playwright pinned exactly in package.json ({pw_pkg})")
check(f"mcr.microsoft.com/playwright:v{pw_pkg}-noble" in dockerfile,
      "Dockerfile runtime base matches playwright version")
installed = json.loads(
    (ROOT / "node_modules/playwright/package.json").read_text())["version"]
check(installed == pw_pkg, f"installed playwright == {pw_pkg}")

print("== Dockerfile ==")
check(dockerfile.count("FROM ") == 2, "multi-stage (2 FROM)")
check("npm ci --ignore-scripts" in dockerfile, "build stage npm ci")
check("npm run build" in dockerfile, "build stage tsc via npm run build")
check("npm ci --omit=dev" in dockerfile, "runtime npm ci --omit=dev")
check("USER pwuser" in dockerfile, "non-root USER pwuser")
check("COPY --from=build /app/dist ./dist" in dockerfile, "copies dist")
check("COPY db/migrations ./db/migrations" in dockerfile,
      "copies db/migrations")
check("COPY src" not in dockerfile.split("AS runtime")[1],
      "runtime stage does not copy src/")
check("HEALTHCHECK" in dockerfile and "/health" in dockerfile,
      "HEALTHCHECK hits /health")
check('CMD ["node", "dist/api/server.js"]' in dockerfile, "CMD is API")
check("EXPOSE 3000" in dockerfile, "EXPOSE 3000")
check("--no-sandbox" not in dockerfile, "no --no-sandbox anywhere")
check("--no-sandbox" not in (ROOT / "src/core/extract.ts").read_text(),
      "extractor does not pass --no-sandbox")

print("== Compose services ==")
svc = compose["services"]
check(set(svc) == {"api", "worker", "migrate", "postgres", "redis"},
      f"services = {sorted(svc)}")
check(svc["api"]["command"] == ["node", "dist/api/server.js"], "api command")
check(svc["worker"]["command"] == ["node", "dist/worker.js"], "worker command")
check(svc["migrate"]["command"] == ["node", "dist/db/migrate-cli.js"],
      "migrate command (explicit one-shot)")
check(svc["migrate"]["restart"] == "no", "migrate restart=no")
for name in ("api", "worker"):
    deps = svc[name]["depends_on"]
    check(deps["postgres"]["condition"] == "service_healthy",
          f"{name} waits postgres healthy")
    check(deps["redis"]["condition"] == "service_healthy",
          f"{name} waits redis healthy")
    check(deps["migrate"]["condition"] == "service_completed_successfully",
          f"{name} waits migrate completed")
for name in svc:
    s = svc[name]
    check("ALL" in (s.get("cap_drop") or []), f"{name} cap_drop ALL")
    check("no-new-privileges:true" in (s.get("security_opt") or []),
          f"{name} no-new-privileges")
    check("healthcheck" in s or name == "migrate",
          f"{name} has healthcheck" + (" (one-shot exempt)" if name == "migrate" else ""))
check("pg_isready" in str(svc["postgres"]["healthcheck"]["test"]),
      "postgres healthcheck pg_isready")
check("ping" in str(svc["redis"]["healthcheck"]["test"]),
      "redis healthcheck ping")
check("/health" in str(svc["api"]["healthcheck"]["test"]),
      "api healthcheck /health")
check("wde-worker-heartbeat" in str(svc["worker"]["healthcheck"]["test"]),
      "worker healthcheck heartbeat file")
worker_ts = (ROOT / "src/worker.ts").read_text()
check("/tmp/wde-worker-heartbeat" in worker_ts,
      "worker.ts touches the same heartbeat path")
ports = svc["api"]["ports"]
check(len(ports) == 1 and str(ports[0]).startswith("127.0.0.1:"),
      f"api port loopback-only ({ports})")
check(str(ports[0]).endswith(":3000"), "api container port 3000 == EXPOSE/PORT")
check("ports" not in svc["worker"] and "ports" not in svc["postgres"]
      and "ports" not in svc["redis"], "worker/postgres/redis publish no ports")
nets = compose["networks"]
check(nets["data"].get("internal") is True, "data network internal")
check(set(svc["postgres"]["networks"]) == {"data"}, "postgres only on data")
check(set(svc["redis"]["networks"]) == {"data"}, "redis only on data")
check(set(svc["worker"]["networks"]) == {"data", "egress"},
      "worker on data+egress")
check(set(svc["api"]["networks"]) == {"data", "edge"}, "api on data+edge")
vols = compose["volumes"]
check(set(vols) == {"pgdata", "redisdata", "storage"}, "named volumes")
check("storage:/app/storage" in svc["api"]["volumes"]
      and "storage:/app/storage" in svc["worker"]["volumes"],
      "api+worker share storage volume at STORAGE_ROOT")
check(svc["api"].get("read_only") is True and svc["worker"].get("read_only") is True,
      "api/worker read_only rootfs (via merge key)")
check("env_file" not in json.dumps(svc),
      "no env_file injection (POSTGRES_PASSWORD stays out of worker)")
check("wde_dev_password" not in (ROOT / "docker-compose.yml").read_text(),
      "no hardcoded dev password left in compose")
check("schema.sql" not in (ROOT / "docker-compose.yml").read_text(),
      "no initdb schema.sql shortcut; migrations only")

print("== Env consistency (compose vs config.ts vs .env.example) ==")
config_vars = set(re.findall(r"^\s{2}([A-Z][A-Z0-9_]+):", config_ts, re.M))
print(f"  config.ts vars: {sorted(config_vars)}")
app_env = compose["x-app-env"]
compose_vars = set(app_env)
extra = compose_vars - config_vars - {"WORKER_HEARTBEAT_FILE"}
check(not extra, f"compose app env vars all known to config (extra={extra})")
missing = config_vars - compose_vars - {"BROWSER_WORKERS", "EXPORT_QUEUE_NAME"}
check(not missing,
      f"compose passes all config vars except legacy/optional (missing={missing})")
check(str(app_env["PORT"]) == "3000", "compose PORT=3000")
check(app_env["HOST"] == "0.0.0.0", "compose HOST=0.0.0.0 inside container")
check(app_env["STORAGE_ROOT"] == "/app/storage", "compose STORAGE_ROOT")
check("@postgres:5432/" in app_env["DATABASE_URL"], "DATABASE_URL -> postgres svc")
check(app_env["REDIS_URL"] == "redis://redis:6379", "REDIS_URL -> redis svc")
# defaults embedded in ${VAR:-default} must match config.ts defaults
expected_defaults = {
    "QUEUE_NAME": "extraction", "WORKER_CONCURRENCY": "2",
    "JOB_TIMEOUT_SECONDS": "900", "JOB_MAX_ATTEMPTS": "3",
    "JOB_RETRY_BACKOFF_MS": "5000", "CANCEL_POLL_INTERVAL_MS": "1000",
    "MAX_JOB_PAGES": "20", "MAX_CRAWL_DEPTH": "2",
    "MAX_ASSET_BYTES": "25000000", "MAX_TOTAL_BYTES": "200000000",
    "MAX_ASSETS": "500", "RATE_LIMIT_MAX": "120",
    "RATE_LIMIT_WINDOW_SECONDS": "60", "EXPORT_TTL_HOURS": "24",
}
for var, default in expected_defaults.items():
    check(app_env[var] == f"${{{var}:-{default}}}",
          f"compose default {var}={default}")
    check(f"default({default.replace('_', '')})" in config_ts.replace("_", "")
          or f'default("{default}")' in config_ts
          or default in config_ts,
          f"config.ts default for {var} mentions {default}")
env_vars = set(re.findall(r"^#?\s*([A-Z][A-Z0-9_]+)=", env_example, re.M))
missing_env = config_vars - env_vars
check(not missing_env,
      f".env.example covers every config var (missing={missing_env})")
for var in ("POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "API_PORT"):
    check(var in env_vars, f".env.example documents compose var {var}")
check("CHANGE_ME" in env_example, ".env.example passwords are placeholders")

print("== CI workflow ==")
ci_text = (ROOT / ".github/workflows/ci.yml").read_text()
for needle in ("npm ci", "format:check", "typecheck", "npm test",
               "npm run build", "npm run smoke", "docker build",
               "docker compose config", "docker compose up"):
    check(needle in ci_text, f"CI runs: {needle}")
check(set(ci["jobs"]) == {"test", "docker"}, "CI jobs: test + docker")

print("== Scripts ==")
for script in ("format", "format:check", "smoke", "typecheck", "test", "build"):
    check(script in pkg["scripts"], f"package.json script {script}")
check("prettier" in pkg["devDependencies"], "prettier devDependency")

print(f"\n{oks} checks passed, {len(fails)} failed")
if fails:
    print("FAILED:", *fails, sep="\n  ")
    sys.exit(1)

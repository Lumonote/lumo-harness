#!/usr/bin/env bash
# Local regression only. No production credentials, release claims or external model calls.
set -euo pipefail
umask 077
usage() {
  echo 'Usage: bash platform/deploy/upgrade-local.sh --execute NEW_OUTPUT_DIRECTORY [--cached-images] [--tmpfs-postgres]' >&2
  echo 'Runs Go and TypeScript regressions against temporary Docker PostgreSQL and Redis.' >&2
}
if [[ $# == 0 ]]; then usage; exit 0; fi
if [[ $# -lt 2 || $1 != --execute || -z $2 ]]; then usage; exit 2; fi
destination="$2"
shift 2
cached=false
pg_storage=()
for option in "$@"; do
  case "$option" in
    --cached-images) cached=true ;;
    # For local regression only. Data does not survive a database container stop.
    --tmpfs-postgres) pg_storage=(--tmpfs /var/lib/postgresql/data:rw,size=2g) ;;
    *) usage; exit 2 ;;
  esac
done
platform="$(cd -- "$(dirname -- "$0")/.." && pwd)"
for cmd in docker go node pnpm git; do
  command -v "$cmd" >/dev/null || { echo "Missing $cmd" >&2; exit 2; }
done
# The client runs on this host. An external daemon's loopback is not this host.
endpoint="${DOCKER_HOST:-}"
if [[ -z "$endpoint" || -n "${DOCKER_CONTEXT:-}" ]]; then
  endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$(docker context show)")"
fi
case "$endpoint" in
  unix://*|npipe://*) ;;
  *) echo 'Use a local Docker engine, not a remote context.' >&2; exit 2 ;;
esac
mkdir -- "$destination"
out="$(cd -- "$destination" && pwd)"
cd "$platform"
pin="$(node -p 'require("./dsh-pin.json").sha')"
actual="$(git -C ../deepseek-harness rev-parse HEAD)"
[[ "$actual" == "$pin" ]] || { echo 'Unexpected DSH revision. See the upgrade checklist.' >&2; exit 2; }
{
  echo 'scope=local-integration'
  echo "options=$*"
  echo "upstream=$actual"
  echo "platform_head=$(git rev-parse HEAD)"
  echo "node=$(node --version)"
  echo "pnpm=$(pnpm --version)"
  go version
  git status --porcelain -- . ../docs
} > "$out/source.txt"
echo "Local reports: $out"
unset DATABASE_URL PGSERVICE PGHOST PGPASSWORD PGUSER PGDATABASE PGPORT PGOPTIONS PGHOSTADDR
unset REDIS_URL SESSION_LOG_TEST_REDIS OBJECT_STORE_TEST_ENDPOINT OBJECT_STORE_TEST_CREDS NODE_USE_ENV_PROXY GOFLAGS
unset SESSION_LOG_TEST_DSN METERING_TEST_DSN STORAGE_TEST_DSN JOB_CONTROL_TEST_DSN
# Disallow inherited deployment settings from directing tests to real installations.
while IFS= read -r key; do
  case "$key" in LUMO_*) unset "$key";; esac
done < <(compgen -e)

image=pgvector/pgvector:pg16
redis_image=redis:7-alpine
if [[ "$cached" == true ]]; then
  echo 'Using local images only' > "$out/docker-pull.log"
else
  docker pull "$image" > "$out/docker-pull.log"
  docker pull "$redis_image" >> "$out/docker-pull.log"
fi
# Use the inspected IDs even if another process refreshes the tags mid-run.
image="$(docker image inspect "$image" --format '{{.Id}}')"
redis_image="$(docker image inspect "$redis_image" --format '{{.Id}}')"
printf '%s\n' "$image" > "$out/image.txt"
printf '%s\n' "$redis_image" > "$out/redis-image.txt"
secret="$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')"
container=
redis_container=
cleanup() {
  if [[ -n "$redis_container" ]]; then
    docker rm -fv "$redis_container" >/dev/null || echo "Remove only temporary container $redis_container" >&2
  fi
  if [[ -n "$container" ]]; then
    docker rm -fv "$container" >/dev/null || echo "Remove only temporary container $container" >&2
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Do not put the generated password in the argument list or saved reports.
container="$(POSTGRES_PASSWORD="$secret" docker run --pull=never --detach --publish 127.0.0.1::5432 \
  --env POSTGRES_PASSWORD --env POSTGRES_USER=lumo_test --env POSTGRES_DB=postgres \
  --label lumo.scope=upgrade-local ${pg_storage[@]+"${pg_storage[@]}"} "$image" -c max_wal_size=256MB)"
printf '%s\n' "$container" > "$out/container.txt"
for ((n=0; n<90; n++)); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U lumo_test -d postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$container" pg_isready -h 127.0.0.1 -U lumo_test -d postgres
endpoint="$(docker port "$container" 5432/tcp)"
[[ "$endpoint" =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo 'Unexpected database port' >&2; exit 1; }
# Collaborator's legacy WAL import regression needs an actual Redis endpoint.
redis_container="$(docker run --pull=never --detach --publish 127.0.0.1::6379 --label lumo.scope=upgrade-local \
  "$redis_image" redis-server --save '' --appendonly no)"
printf '%s\n' "$redis_container" > "$out/redis-container.txt"
for ((n=0; n<30; n++)); do
  if [[ "$(docker exec "$redis_container" redis-cli ping 2>/dev/null)" == PONG ]]; then break; fi
  sleep 1
done
[[ "$(docker exec "$redis_container" redis-cli ping)" == PONG ]] || { echo 'Redis unavailable' >&2; exit 1; }
redis_endpoint="$(docker port "$redis_container" 6379/tcp)"
[[ "$redis_endpoint" =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo 'Unexpected Redis port' >&2; exit 1; }
export LUMO_TEST_REDIS_ADDR="$redis_endpoint"
new_database() {
  local db="$1"
  docker exec "$container" createdb -U lumo_test "$db"
  export LUMO_TEST_PG_DSN="postgresql://lumo_test:$secret@$endpoint/$db?sslmode=disable"
}
for module in collaborator governance connector-gateway flows llm-gateway observability; do
  echo "Go: $module"
  new_database "test_${module//-/_}"
  (
    cd "$platform/control-plane/$module"
    go list ./... > "$out/$module.packages"
    go test -p 1 -json -count=1 -timeout 30m ./... > "$out/$module.jsonl" || {
      echo "Go tests failed. See $out/$module.jsonl" >&2
      exit 1
    }
    node "$platform/tools/verify-go-test-report.mjs" "$out/$module.jsonl" --packages "$out/$module.packages"
  )
done

new_database test_thread_http
(
  cd "$platform/control-plane/collaborator"
  go list -tags=thread_http ./internal/store > "$out/thread-http.packages"
  go test -p 1 -tags=thread_http -count=1 -timeout=180s -json -run '^TestThreadDispatchNetworkFaults$' ./internal/store > "$out/thread-http.jsonl"
  node "$platform/tools/verify-go-test-report.mjs" "$out/thread-http.jsonl" --packages "$out/thread-http.packages"
  node --input-type=module - "$out/thread-http.jsonl" <<'NODE'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const prefix = 'TestThreadDispatchNetworkFaults/'
const scenarios = ['healthy', 'read-first', 'finish-request', 'finish-reply', 'finish-outage',
  'round-reply', 'legacy-first', 'checkpoint-reply', 'admission-reply', 'claim-reply']
const passed = readFileSync(process.argv[2], 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  .filter(event => event.Action === 'pass' && event.Test?.startsWith(prefix))
  .map(event => event.Test.slice(prefix.length))
assert.deepEqual(passed.sort(), scenarios.sort(), 'Thread fault coverage changed')
NODE
)

run_specs() {
  local group="$1"
  shift
  for file in "$@"; do [[ -f "$file" ]] || { echo "Missing test: $file" >&2; exit 1; }; done
  new_database "test_$group"
  echo "Vitest: $group"
  pnpm exec vitest run --maxWorkers=1 --testTimeout=60000 --hookTimeout=60000 \
    --reporter=default --reporter=json --outputFile.json="$out/$group.json" "$@"
  node tools/verify-platform-test-report.mjs "$out/$group.json"
  node --input-type=module - "$out/$group.json" "$@" <<'NODE'
import { readFileSync, realpathSync } from 'node:fs'
import assert from 'node:assert/strict'
const report = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const expected = process.argv.slice(3).map(path => realpathSync(path))
const observed = report.testResults.map(row => realpathSync(row.name))
assert.deepEqual(observed.sort(), expected.sort(), 'Vitest did not execute exactly the requested files')
NODE
}
run_specs schema shared/__tests__/ddl-ownership.spec.ts
run_specs dispatch dsh-plugins/agent-teams/__tests__/thread*.spec.ts \
  dsh-plugins/metering/__tests__/pending-delegation.pg.spec.ts
run_specs runtime dsh-plugins/subagent-host/__tests__/{governed*,run-review*}.spec.ts
run_specs worktrees dsh-plugins/acp-engines/__tests__/project*.spec.ts \
  dsh-plugins/acp-engines/__tests__/worktree-clone.spec.ts
run_specs workbench dsh-plugins/lumo-ui/__tests__/{delivery-checks,task-questions,thread-attention-panel,workbench-responsiveness,visual-evidence,plan-delivery,worktree-review,project-workflow-panel,history-scale,conversation-durability,team-launcher,chat-remote-execution}.spec.tsx \
  dsh-plugins/lumo-ui/__tests__/{thread-attention,task-evidence-proxy,management-progress-api}.spec.ts
printf 'Local regression completed. Separate release evidence is required.\n' | tee "$out/local-completed.txt"

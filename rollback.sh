#!/bin/bash
# Disposable runner only. This test never targets an existing project.
set -euo pipefail
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
test "$(docker context show)" = default
test -z "${DOCKER_HOST:-}"
good=$1
export PAPELEO_IMAGE="$good"
project="fixture-${GITHUB_RUN_ID}"
dc() { docker compose --env-file /dev/null -p "$project" -f compose.yaml "$@"; }
existing=$(dc ps -aq)
test -z "$existing"
dc config --quiet
trap 'dc down --timeout 5' EXIT
up() { dc up --no-build --pull never --force-recreate -d --wait --wait-timeout 120; }
check_good() {
  local id
  id=$(dc ps -q web)
  test "$(docker inspect -f '{{.Image}}' "$id")" = "$good"
  test "$(docker port "$id" 8080/tcp)" = 127.0.0.1:18080
  test "$(docker inspect -f '{{.State.Health.Status}}' "$id")" = healthy
  test "$(docker inspect -f '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.RestartPolicy.Name}}' "$id")" = '500000000 268435456 128 true unless-stopped'
  test "$(docker inspect -f '{{len .HostConfig.PortBindings}}' "$id")" = 1
  python3 -I -c 'import errno,socket
with socket.socket(socket.AF_INET6) as s:
    s.settimeout(2)
    if s.connect_ex(("::1",18080)) != errno.ECONNREFUSED:
        raise SystemExit("IPv6 refusal unproven")'
  test "$(docker network inspect -f '{{.Internal}}' "${project}_private")" = true
  docker exec "$id" sh -ec 'test "$(id -u)" = 10001 && ! grep -q "^[^[:space:]]*[[:space:]]*00000000[[:space:]]" /proc/net/route'
  python3 -I http_test.py
  test "$(docker inspect -f '{{.RestartCount}} {{.State.OOMKilled}}' "$id")" = '0 false'
  docker exec "$id" sh -ec 'cd /sys/fs/cgroup && cat memory.peak pids.peak cpu.stat memory.events'
}
up
check_good
id=$(dc ps -q web)
timeout 110 bash -ec 'until [ "$(docker inspect -f "{{range .State.Health.Log}}{{println .ExitCode}}{{end}}" "$1" | grep -c "^0$")" -ge 3 ]; do sleep 3; done' -- "$id"
test "$(docker inspect -f '{{.State.Health.FailingStreak}}' "$id")" = 0
dc stop web
running=$(dc ps --status running -q web)
test -z "$running"
dc start web
timeout 45 bash -ec 'until [ "$(docker inspect -f "{{.State.Health.Status}}" "$1")" = healthy ]; do sleep 1; done' -- "$id"
check_good
# Only the disposable second image has the corrupt index. Its probe still expects the original.
cp -R context broken
printf 'broken\n' > broken/site/index.html
docker build --network=none --pull=false --no-cache --platform linux/amd64 \
  --provenance=false -t "failed-fixture:${GITHUB_RUN_ID}" broken
bad=$(docker image inspect -f '{{.Id}}' "failed-fixture:${GITHUB_RUN_ID}")
test "$bad" != "$good"
export PAPELEO_IMAGE="$bad"
dc up --no-build --pull never --force-recreate -d
id=$(dc ps -q web)
test "$(docker inspect -f '{{.Image}}' "$id")" = "$bad"
timeout 20 sh -ec 'until curl --noproxy "*" -fsS http://127.0.0.1:18080/healthz >/dev/null; do sleep 1; done'
python3 -I http_test.py broken
if docker exec "$id" /usr/local/bin/check-release; then exit 1; fi
if python3 -I http_test.py > failure.log 2>&1; then exit 1; fi
grep -q 'ValueError: served hash' failure.log
start=$SECONDS
export PAPELEO_IMAGE="$good"
up
check_good
elapsed=$((SECONDS-start))
echo "Restored verified local image and all served bytes in $elapsed seconds"
test "$elapsed" -le 150

#!/bin/bash
# Disposable fixture only. Operator mode requires a private rootless endpoint.
set -Eeuo pipefail
trap 'echo "rollback failed at line $LINENO" >&2' ERR
good=$1
[[ $good =~ ^sha256:[a-f0-9]{64}$ ]]
if [[ ${2:-} == --local-rootless ]]; then
  test "$#" = 2
  test -z "${GITHUB_ACTIONS:-}"
  test "$EUID" != 0
  test "${DOCKER_HOST:-}" = "unix:///run/user/$EUID/docker.sock"
  test -z "${DOCKER_CONTEXT:-}"
  docker info --format '{{json .SecurityOptions}}' | grep -q '"name=rootless"'
  [[ $FIXTURE_ID =~ ^local-[a-f0-9]{12}$ ]]
  run_id=$FIXTURE_ID
else
  test "$#" = 1
  test "${RUNNER_ENVIRONMENT:-}" = github-hosted
  test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
  test "$(docker context show)" = default
  test -z "${DOCKER_HOST:-}"
  [[ $GITHUB_RUN_ID =~ ^[0-9]+$ ]]
  run_id=$GITHUB_RUN_ID
fi
export PAPELEO_IMAGE="$good"
project="fixture-${run_id}"
dc() { docker compose --env-file /dev/null -p "$project" -f compose.yaml "$@"; }
existing=$(dc ps -aq)
test -z "$existing"
dc config --quiet
trap 'dc down --timeout 5' EXIT
up() { dc up --no-build --pull never --force-recreate -d --wait --wait-timeout 120; }
check_binding() {
  test "$(docker port "$1" 8080/tcp)" = 127.0.0.1:18080
  test "$(docker inspect -f '{{len .HostConfig.PortBindings}}' "$1")" = 1
  if [[ $run_id == local-* ]]; then
    test "$(ss -H -ltn 'sport = :18080' | awk '{print $4}')" = 127.0.0.1:18080
    # Probe only addresses assigned to this host, without logging them.
    ip -j -4 addr show up scope global | python3 -I -c 'import errno,json,socket,sys
addresses = {a["local"] for link in json.load(sys.stdin) for a in link["addr_info"]}
if not addresses:
    raise SystemExit("No non-loopback IPv4 evidence")
for addr in addresses:
    with socket.socket() as sock:
        sock.settimeout(2)
        if sock.connect_ex((addr,18080)) != errno.ECONNREFUSED:
            raise SystemExit("Non-loopback refusal unproven")
print("Local IPv4 refusals",len(addresses))'
  fi
}
check_good() {
  local id
  id=$(dc ps -q web)
  test "$(docker inspect -f '{{.Image}}' "$id")" = "$good"
  check_binding "$id"
  test "$(docker inspect -f '{{.State.Health.Status}}' "$id")" = healthy
  test "$(docker inspect -f '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.RestartPolicy.Name}}' "$id")" = '500000000 268435456 128 true unless-stopped'
  test "$(docker inspect -f '{{.HostConfig.Privileged}} {{.Config.User}} {{json .HostConfig.CapDrop}}' "$id")" = 'false 10001:10001 ["ALL"]'
  python3 -I -c 'import errno,socket
with socket.socket(socket.AF_INET6) as s:
    s.settimeout(2)
    if s.connect_ex(("::1",18080)) != errno.ECONNREFUSED:
        raise SystemExit("IPv6 refusal unproven")'
  test "$(docker network inspect -f '{{.Driver}} {{.Internal}} {{.EnableIPv6}} {{len .Containers}}' "${project}_private")" = 'bridge false false 1'
  test "$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' "$id")" = "${project}_private"
  docker exec "$id" sh -ec 'test "$(id -u)" = 10001 && grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/1/status && grep -Eq "^CapEff:[[:space:]]+0+$" /proc/1/status'
  docker exec "$id" sh -ec 'cd /sys/fs/cgroup
    test "$(cat memory.max)" = 268435456
    test "$(cat pids.max)" = 128
    set -- $(cat cpu.max)
    test "$((2 * $1))" = "$2"'
  echo 'Verified healthy web, IPv4 loopback only, bridge, limits and hardening'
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
test "$(dc ps -q web)" = "$id"
timeout 45 bash -ec 'until [ "$(docker inspect -f "{{.State.Health.Status}}" "$1")" = healthy ]; do sleep 1; done' -- "$id"
check_good
# Only the disposable second image has the corrupt index. Its probe still expects the original.
cp -R context broken
printf 'broken\n' > broken/site/index.html
docker build --network=none --pull=false --no-cache --platform linux/amd64 \
  --provenance=false -t "failed-fixture:${run_id}" broken
bad=$(docker image inspect -f '{{.Id}}' "failed-fixture:${run_id}")
test "$bad" != "$good"
export PAPELEO_IMAGE="$bad"
dc up --no-build --pull never --force-recreate -d
previous=$id
id=$(dc ps -q web)
test "$previous" != "$id"
check_binding "$id"
test "$(docker inspect -f '{{.Image}}' "$id")" = "$bad"
timeout 20 sh -ec 'until curl --noproxy "*" -fsS http://127.0.0.1:18080/healthz >/dev/null; do sleep 1; done'
python3 -I http_test.py broken
if docker exec "$id" /usr/local/bin/check-release > probe.log 2>&1; then exit 1; fi
grep -q 'index.html: FAILED' probe.log
if python3 -I http_test.py > failure.log 2>&1; then exit 1; fi
grep -q 'ValueError: served hash' failure.log
echo 'Rejected corrupt index through health probe and served hash'
start=$SECONDS
export PAPELEO_IMAGE="$good"
up
test "$(dc ps -q web)" != "$id"
check_good
elapsed=$((SECONDS-start))
echo "Restored verified local image and all served bytes in $elapsed seconds"
test "$elapsed" -le 150

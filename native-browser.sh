#!/bin/bash
# Called only by package.sh on the disposable VM. No application installer.
set -euo pipefail
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
test "${GITHUB_REPOSITORY:-}" = el-sujeto/papeleo-release
test "$(docker context show)" = default
test -z "${DOCKER_HOST:-}"
test "$(id -u)" != 0
[[ "$PWD" == /home/runner/* && "$PWD" == "$GITHUB_WORKSPACE" ]]
source ./images.sh

# Use the integrity-checked CLI for Ubuntu dependencies. Keep the approved
# WebKit bytes rather than resolving a new archive from a CDN.
echo 'browser stage=native-dependencies'
node_bin=$(command -v node)
[[ "$node_bin" == /opt/* || "$node_bin" == /usr/* ]]
"$node_bin" --version
cli=(env -i PATH=/usr/bin:/bin:/usr/sbin HOME=/tmp LANG=C.UTF-8
     "$node_bin" browser/node_modules/playwright-core/cli.js)
test "$("${cli[@]}" --version)" = 'Version 1.66.1'
"${cli[@]}" install-deps chromium webkit
echo 'browser stage=chrome-provenance'
[[ ${ImageVersion:-} =~ ^[0-9]+([.][0-9]+)*$ ]]
echo "browser runner-image=$ImageVersion"
test -x /opt/google/chrome/chrome
chrome_package=$(dpkg-query -W -f='${Version}' google-chrome-stable)
[[ $chrome_package =~ ^[0-9]+([.][0-9]+){3}(-[0-9]+)?$ ]]
echo "browser chrome-stable-package=$chrome_package"
echo 'browser stage=verified-browser-cache'
cache=$(docker create --network none "$PW" true)
trap 'docker rm "$cache" >/dev/null' EXIT
docker cp "$cache:/ms-playwright" browser/browsers
docker rm "$cache" >/dev/null
trap - EXIT
cp browser.cjs browser/test.cjs
chmod -R a+rX,go-w browser

# Bind to this exact unpublished candidate. Recheck before and after each job.
inspect() {
  docker inspect --type container -f '{{.Id}} {{.Image}} {{.State.Running}} {{.State.Pid}} {{.HostConfig.NetworkMode}}' isolated-web
}
snapshot=$(inspect)
read -r cid image running pid network <<< "$snapshot"
[[ "$image" == "$1" && "$running" == true && "$pid" =~ ^[1-9][0-9]*$ && "$network" == none ]]
net=$(docker exec "$cid" readlink /proc/self/ns/net)
[[ "$net" =~ ^net:\[[0-9]+\]$ && "$net" != "$(readlink /proc/self/ns/net)" ]]
for engine in chromium webkit; do
  test "$(inspect)" = "$snapshot"
  echo "browser engine=$engine stage=native-service"
  sudo -n systemd-run --quiet --wait --pipe --collect --service-type=exec \
    -p "NetworkNamespacePath=/proc/$pid/ns/net" -p DynamicUser=yes \
    -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectProc=invisible \
    -p PrivateTmp=yes -p PrivateIPC=yes -p PrivateDevices=yes \
    -p ProtectSystem=strict -p ProtectHome=tmpfs -p TemporaryFileSystem=/run:ro \
    -p "BindReadOnlyPaths=$PWD/browser:/opt/papeleo-check" \
    -p KillMode=control-group -p RuntimeMaxSec=8min \
    /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin LANG=C.UTF-8 HOME=/tmp \
      PLAYWRIGHT_BROWSERS_PATH=/opt/papeleo-check/browsers \
      "$node_bin" /opt/papeleo-check/test.cjs "$engine" "$net" </dev/null
  test "$(inspect)" = "$snapshot"
done

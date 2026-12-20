#!/bin/bash
set -euo pipefail
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
test "${GITHUB_REPOSITORY:-}" = el-sujeto/papeleo-release
test "$(docker context show)" = default
test -z "${DOCKER_HOST:-}"
REV=547a630cd02f69b2bd497b8f69faf605b47189af
source ./images.sh
git init -q source
git -C source -c core.hooksPath=/dev/null fetch --no-tags --depth=1 https://github.com/el-sujeto/papeleo.git "$REV"
test "$(git -C source rev-parse FETCH_HEAD^{tree})" = 124820fb470a637d8ef50b49ac592b291d11b3a7
test "$(git -C source rev-parse FETCH_HEAD)" = "$REV"
git -C source -c core.hooksPath=/dev/null checkout --detach "$REV"
test -z "$(git -C source status --porcelain)"
echo '1fce5ef5565b15316686969a64ca7c96c8be529030c282070f05b8b62e3e1621  source/apps/web/package-lock.json' | sha256sum -c -
docker pull --platform linux/amd64 "$NODE"
docker version --format '{{.Server.Version}}'
docker compose version
docker buildx version
git --version
python3 --version
python3 -I acquire.py
mkdir source/apps/web/{dist,node_modules}
mkdir out
docker run --pull never --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
  --pids-limit 128 --memory 1g --cpus 2 --tmpfs /tmp:rw,nosuid,nodev,size=128m \
  -v "$PWD/source:/src:ro" -v "$PWD/deps/node_modules:/src/apps/web/node_modules:ro" \
  -v "$PWD/out:/src/apps/web/dist:rw" -w /src/apps/web \
  --entrypoint /bin/sh "$NODE" -ec '
    test "$(node --version)" = v22.24.0
    test -z "$(ls -A dist)"
    node build.mjs
    node ../../tests/core.test.cjs
    node test.cjs' > build.log 2>&1 || { echo "Build or regression failure"; exit 1; }
python3 -I assets.py
sha256sum assets.sha256

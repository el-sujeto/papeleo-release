#!/bin/bash
set -euo pipefail
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
test "${GITHUB_REPOSITORY:-}" = el-sujeto/papeleo-release
test "$(docker context show)" = default
test -z "${DOCKER_HOST:-}"
source ./images.sh
REV=547a630cd02f69b2bd497b8f69faf605b47189af
docker pull --platform linux/amd64 "$WEB"
docker pull --platform linux/amd64 "$PW"
mkdir context
cp -R out context/site
cp {Dockerfile,nginx.conf,check-release} context/
cp assets.sha256 context/
printf '{"revision":"%s","assets":"%s"}\n' "$REV" "$(sha256sum assets.sha256 | cut -d' ' -f1)" > context/release.json
cp context/release.json context/site/
chmod 755 context/site{,/standard_fonts}
find context/site -type f -exec chmod 644 {} +
docker build --network=none --pull=false --no-cache --platform linux/amd64 \
  --provenance=false -t "papeleo-candidate:$REV" context
IMAGE_ID=$(docker image inspect --format '{{.Id}}' "papeleo-candidate:$REV")
docker run --rm --network none --read-only --tmpfs /tmp --user 10001:10001 \
  --cap-drop ALL --security-opt no-new-privileges "$IMAGE_ID" -t
docker run -d --name isolated-web --network none --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777 \
  --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
  --cpus 0.5 --memory 256m --pids-limit 128 "$IMAGE_ID"
trap 'docker rm -f isolated-web >/dev/null' EXIT
timeout 30 sh -ec 'until docker exec isolated-web /usr/local/bin/check-release; do sleep 1; done'
echo 'browser stage=profile-fetch'
curl -q -fsS --proto '=https' --max-time 30 --max-filesize 32768 \
  -o playwright-seccomp.json \
  https://raw.githubusercontent.com/microsoft/playwright/v1.66.1/utils/docker/seccomp_profile.json
echo 'cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849  playwright-seccomp.json' | sha256sum -c -
cp browser.cjs browser/test.cjs
for engine in chromium webkit; do
  profile=()
  if [[ "$engine" == chromium ]]; then
    profile=(--security-opt "seccomp=$PWD/playwright-seccomp.json")
  fi
  echo "browser engine=$engine stage=container-start"
  docker run --rm --init --network container:isolated-web --read-only --user pwuser \
    --cap-drop ALL --security-opt no-new-privileges "${profile[@]}" --shm-size 512m \
    --tmpfs /tmp:rw,nosuid,nodev,size=1g,mode=1777 -e HOME=/tmp -e PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    -v "$PWD/browser:/kit:ro" --entrypoint node "$PW" /kit/test.cjs "$engine"
done
echo 'browser stage=nginx-log-check'
docker logs isolated-web > runtime.log 2>&1
test ! -s runtime.log
docker stop isolated-web
docker rm isolated-web
trap - EXIT
./rollback.sh "$IMAGE_ID"
mkdir export
docker image inspect "$WEB" -f '{{json .RootFS.Layers}}' > base.json
docker image save --platform linux/amd64 -o export/candidate.tar "papeleo-candidate:$REV"
cp assets.sha256 context/release.json export/
python3 -I verify.py export base.json "$IMAGE_ID" > export/verified.json
cat export/verified.json
printf '%s\n' "$GITHUB_SHA" > export/kit.txt
(cd export && sha256sum candidate.tar assets.sha256 release.json verified.json kit.txt > SHA256SUMS)
test "$(du -sb export | cut -f1)" -le 170000000

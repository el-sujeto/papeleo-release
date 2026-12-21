# Papeleo browser candidate kit

Manual experiment for public source [547a630](https://github.com/el-sujeto/papeleo/tree/547a630cd02f69b2bd497b8f69faf605b47189af). No deployment, publishing to a registry or automatic trigger. This repository contains recipes and synthetic fixtures only.

## Review boundary

Use only standard public GitHub-hosted Ubuntu x64 VMs. Check free capacity and paid usage controls first. Require an independently reviewed full kit commit, frozen main, no untrusted writers, and an existing candidate-review environment restricted to main with a human reviewer. Missing environments can be auto-created unprotected. Verify effective rules outside the workflow before every dispatch. The dispatch input is a consistency check. Whoever can edit the workflow or act through an authorized account may bypass in-repository checks. Keep release acceptance independent.

Both jobs use fresh runners and check out the same exact kit. GitHub-hosted runners and host tools are mutable. Record versions. The runner has internet and disposable daemon access. Package acquisition permits fixed registry URLs with no redirects. Source execution is nonroot, network-disabled, read-only except output and temporary space, without socket or credentials. Native Chrome Stable and WebKit share only loopback with an unpublished nginx fixture. Do not relax sandboxing to obtain a pass.

## Inputs

- Node 22.24.0 bookworm slim, nginx 1.30.9 Alpine 3.24 and Playwright 1.66.1 Noble. Linux amd64 manifest digests are in images.sh and Dockerfile. Review exact action commits, images and current advisories before dispatch. Digest verification binds bytes but does not establish safety.
- build.sh verifies the commit, tree and lock. acquire.py materializes exactly seven nonoptional npm packages and the separate matching playwright-core, checking SHA-512 before reading package archives. No npm, npx, native canvas or lifecycle scripts. This deliberate deviation from npm ci applies only to the pinned source above. Revisit the resolver on any update. [GHSA-3966-f6p6-2qr9](https://github.com/advisories/GHSA-3966-f6p6-2qr9) was withdrawn. The underlying [node-tar finding](https://github.com/advisories/GHSA-34x7-hfp2-rc4v) affects tar below 7.5.7. The helper uses standard Python archive reading and rejects links.
- assets.py checks all 40 static files including fonts and license content. The second job compares the manifest digest from the first before packaging. Reproducibility here covers static bytes only.

## Tests and output

Run `node --test test_browser.cjs` for offline harness checks. Only the second disposable runner invokes native-browser.sh, after the manifest comparison and candidate health check.

The integrity-verified Playwright 1.66.1 CLI runs its standard `install-deps chromium webkit` command as the runner. This can use the runner's existing sudo for Ubuntu package installation. The CLI and current signed package sources are trusted for setup. The runner's Node and system libraries are mutable. WebKit stays pinned by copying /ms-playwright from a never-started container of the pinned Noble image. Only the browser cache is used. There is no npx resolution or fallback download.

Each engine runs in a separate transient systemd service with a dynamic unprivileged identity, an empty capability set, no privilege escalation, private temporary storage, a read-only test directory and a minimal environment. The runner uses its existing authority to join only the isolated nginx network namespace. The harness requires that namespace, loopback-only interfaces and routes, no exposed runner home or control sockets, and working local health. Native execution shares the disposable VM kernel and host libraries. Never run this launcher on a persistent host.

The Chromium engine uses the runner's existing Google Chrome Stable via the Playwright `chrome` channel. Record the runner image version and Chrome package version printed before launch. Hash /opt/google/chrome/chrome for Stable and the pinned WebKit executable for WebKit. Chrome can change between runs. There is no browser installation or fallback.

Chrome must pass its internal renderer namespace and seccomp checks before handling fixtures. Do not disable sandboxing or change runner-wide namespace policy if this fails. Both engines must pass. Read the engine, last stage, observations and failure category together. A generic sandbox warning does not establish a denial. Only an explicit AppArmor user namespace creation denial is attributed to AppArmor. Raw stderr, traces and documents do not belong in public logs or artifacts.

browser.cjs exercises synthetic PDFs, rendered page identity, duplicate and swap rejection, errors, forms, exports, previews and privacy controls. The locked fixture simulates an encryption marker. Chrome and WebKit automation cannot establish physical Safari behavior. Pre-call instrumentation, CSP events and request interception are complementary. They cannot prove all browser internals or worker activity are observable.

Exercise the corrected Compose and rollback logic locally before publication wherever practical. Use a reviewed disposable fixture under operator control. The local rootless mode of rollback.sh takes the known-good image ID and `--local-rootless` with a unique FIXTURE_ID. The normal workflow retains its hosted runner checks. Never grant a development agent daemon access.

Only the Compose service uses a dedicated standard bridge with outbound access and one IPv4 loopback publication. The browser fixture remains network-disabled except for shared loopback. The rollback drill tests HTTP, limits, restart and a corrupt-index image, then times restoration and full asset reads. The fixture uses a single loopback port. A missing ingress route, unavailable sandbox, incompatible archive or failed assertion blocks export. No production recovery inference.

A successful run produces one short-lived candidate archive plus manifests. Record the approved workflow commit, run, artifact ID, transport digest and printed verification values independently. Reject unexpected files. In a separate clean review environment use the exact approved kit, independently obtained pinned nginx base diff IDs as a JSON array, and the independently recorded configuration ID.

~~~bash
python3 -I verify.py ARTIFACT_DIRECTORY TRUSTED_BASE_IDS_JSON sha256:EXPECTED_CONFIG_HEX
~~~

Compare every returned digest with the approved record and the static manifest with both job outputs. The verifier reads an uncompressed single-image Docker save archive with OCI metadata and plain or gzip layers. It never imports or runs the image.

The [Docker 28 classic exporter](https://github.com/moby/moby/blob/v28.0.4/image/tarexport/save.go#L412-L471) also emits a repositories map and V1 compatibility records outside the OCI graph. The verifier accepts this complete set only when the map matches the approved tag and top diff ID and every record matches the bytes reconstructed from the verified config and layer chain. Partial sets, unknown files and changed records fail. A different exporter layout requires review. Run `python3 -B test_verify.py` for offline regression checks.

Internal consistency alone cannot authenticate a bundle. Review the final layer inventory and outstanding security findings before any release decision.

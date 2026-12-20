# Papeleo browser candidate kit

Manual experiment for public source [547a630](https://github.com/el-sujeto/papeleo/tree/547a630cd02f69b2bd497b8f69faf605b47189af). No deployment, publishing to a registry or automatic trigger. This repository contains recipes and synthetic fixtures only.

## Review boundary

Use only standard public GitHub-hosted Ubuntu x64 VMs. Check free capacity and paid usage controls first. Require an independently reviewed full kit commit, frozen main, no untrusted writers, and an existing candidate-review environment restricted to main with a human reviewer. Missing environments can be auto-created unprotected. Verify effective rules outside the workflow before every dispatch. The dispatch input is a consistency check. Whoever can edit the workflow or act through an authorized account may bypass in-repository checks. Keep release acceptance independent.

Both jobs use fresh runners and check out the same exact kit. GitHub-hosted runners and host tools are mutable. Record versions. The runner has internet and disposable daemon access. Package acquisition permits fixed registry URLs with no redirects. Source execution is nonroot, network-disabled, read-only except output and temporary space, without socket or credentials. Chromium and WebKit share only loopback with an unpublished nginx fixture. Do not relax sandboxing to obtain a pass.

## Inputs

- Node 22.24.0 bookworm slim, nginx 1.30.9 Alpine 3.24 and Playwright 1.66.1 Noble. Linux amd64 manifest digests are in images.sh and Dockerfile. Review exact action commits, images and current advisories before dispatch. Digest verification binds bytes but does not establish safety.
- build.sh verifies the commit, tree and lock. acquire.py materializes exactly seven nonoptional npm packages and the separate matching playwright-core, checking SHA-512 before reading package archives. No npm, npx, native canvas or lifecycle scripts. This deliberate deviation from npm ci applies only to the pinned source above. Revisit the resolver on any update. [GHSA-3966-f6p6-2qr9](https://github.com/advisories/GHSA-3966-f6p6-2qr9) was withdrawn. The underlying [node-tar finding](https://github.com/advisories/GHSA-34x7-hfp2-rc4v) affects tar below 7.5.7. The helper uses standard Python archive reading and rejects links.
- assets.py checks all 40 static files including fonts and license content. The second job compares the manifest digest from the first before packaging. Reproducibility here covers static bytes only.

## Tests and output

Run `node --test test_browser.cjs` for offline harness checks. In the candidate job, Chromium and WebKit run sequentially in separate nonroot containers. Chromium requires sandboxing and the [Playwright 1.66.1 seccomp profile](https://github.com/microsoft/playwright/blob/v1.66.1/utils/docker/seccomp_profile.json). The runner fetches the profile over HTTPS and verifies its SHA-256 before use. This replaces the browser container's Docker default filter with the upstream allowlist, including namespace creation. WebKit retains Docker's default filter. Neither engine shares host IPC. There is no less restricted retry.

Read the last engine, stage and failure category together. A failure during container startup can precede any JavaScript output. Observations identify disallowed activity without dumping request details. A launch category is a diagnostic hint. Only a passed stage after browser close marks engine success. Do not enable raw browser debug output or upload traces to public logs.

browser.cjs exercises synthetic PDFs, rendered page identity, duplicate and swap rejection, errors, forms, exports, previews and privacy controls. The locked fixture simulates an encryption marker. Chromium and WebKit automation cannot establish physical Safari behavior. Pre-call instrumentation, CSP events and request interception are complementary. They cannot prove all browser internals or worker activity are observable.

rollback.sh is for an empty disposable runner only. It tests HTTP, limits, restart and a corrupt-index image, then times restoration and full asset reads. The fixture uses a single loopback port. A missing ingress route, unavailable sandbox, incompatible archive or failed assertion blocks export. No production recovery inference.

A successful run produces one short-lived candidate archive plus manifests. Record the approved workflow commit, run, artifact ID, transport digest and printed verification values independently. Reject unexpected files. In a separate clean review environment use the exact approved kit, independently obtained pinned nginx base diff IDs as a JSON array, and the independently recorded configuration ID.

~~~bash
python3 -I verify.py ARTIFACT_DIRECTORY TRUSTED_BASE_IDS_JSON sha256:EXPECTED_CONFIG_HEX
~~~

Compare every returned digest with the approved record and the static manifest with both job outputs. The verifier reads an uncompressed single-image Docker save archive with OCI metadata and plain or gzip layers. It never imports or runs the image. Internal consistency alone cannot authenticate a bundle. Review the final layer inventory and outstanding security findings before any release decision.

# Repository guide

- `actions/` contains the public capture composite and internal restore, envelope and release actions; `.github/workflows/` owns reusable workflows and validation.
- Keep capture and send on the shared `actions/publish-envelope` implementation. Preserve the v1 payload contract and use same-commit `$/` references internally. Pin third-party actions to full commit SHAs.
- Do not run production delivery in tests, check out caller code in the notifier, log credentials or response bodies, or reconstruct missing artifacts.
- Native build entry points in `.github/workflows/` own toolchain setup and Actions artifact handoff. Keep app-specific tests, package assembly and verification, and signing implementation in caller repositories.
- `release-v1.yml` owns native release orchestration: protect the caller's default branch, serialize verification/selection through publication, and never publish a subset of selected builds. Keep `contents: write` on the publisher alone; do not pass write credentials to caller hooks. Separate release inputs and non-secret Windows diagnostics; never publish diagnostic artifacts as release assets.
- Do not have shared release workflows add or refresh a Current downloads table in a caller's README. Keep download listings on GitHub Releases; callers can link there from their documentation.
- Run `node --test tests/*.test.mjs` under Node.js 24 with PowerShell 7 on `PATH`. After an authorized push, inspect the exact commit's `Validate workflow components` run to verify GitHub's hosted cross-job artifact round trip; its manual run also covers native fixtures.

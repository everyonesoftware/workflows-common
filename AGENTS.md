# Repository guide

- `actions/` contains the setup, artifact, release-notes and release actions; `.github/workflows/` owns reusable workflows and validation.
- Native build entry points in `.github/workflows/` own toolchain setup and Actions artifact handoff. Keep app-specific tests, package assembly and verification, and signing implementation in caller repositories.
- `release-v1.yml` owns native release orchestration: protect the caller's default branch, serialize verification/selection through publication, and never publish a subset of selected builds. Keep `contents: write` on the publisher alone; do not pass write credentials to caller hooks. Separate release inputs and non-secret Windows diagnostics; never publish diagnostic artifacts as release assets.
- Do not have shared release workflows add or refresh a Current downloads table in a caller's README. Keep download listings on GitHub Releases; callers can link there from their documentation.
- Run `node --test tests/*.test.mjs` under Node.js 24 with PowerShell 7 on `PATH`. A manual run of `Validate workflow components` also covers native fixtures.

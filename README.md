# Shared GitHub workflows

`actions/capture-image-v1` and `.github/workflows/notify-image-v1.yml` connect a successful GHCR push to a Services publication notification. They do not build, push, retag, deploy, or query a registry. GitHub.com is required: same-repository `$/` references resolve at the commit of the workflow or composite action that contains them.

## Caller integration

Pin **both** entries to the same reviewed, full commit SHA of this repository. In this example, `COMMON_COMMIT_SHA` is a placeholder for that external pin. Add the capture step immediately after the successful image push. The example assumes the existing `publish` job has a `push` step with `outputs.digest`, the exact pushed tag list comes from `meta`, and the numeric build number comes from `build_version`.

```yaml
# Add to the existing publish job:
outputs:
  services_artifact: ${{ steps.services_capture.outputs.artifact }}
steps:
  # Existing version, metadata and successful image push steps go here.
  - name: Capture the image that was just pushed
    id: services_capture
    uses: everyonesoftware/workflows-common/actions/capture-image-v1@COMMON_COMMIT_SHA
    with:
      digest: ${{ steps.push.outputs.digest }}
      tags: ${{ steps.meta.outputs.tags }}
      version: ${{ steps.build_version.outputs.number }}
```

```yaml
# Add under jobs in the same caller workflow:
notify_services:
  needs: publish
  if: ${{ !cancelled() && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main' && needs.publish.result == 'success' && needs.publish.outputs.services_artifact != '' && vars.SERVICES_PUBLISH_NOTIFICATIONS == 'true' }}
  uses: everyonesoftware/workflows-common/.github/workflows/notify-image-v1.yml@COMMON_COMMIT_SHA
  permissions:
    contents: read
    id-token: write
  with:
    artifact: ${{ needs.publish.outputs.services_artifact }}
    services-url: ${{ vars.SERVICES_PUBLISH_URL }}
    tailscale-client-id: ${{ vars.TAILSCALE_CLIENT_ID }}
    tailscale-audience: ${{ vars.TAILSCALE_AUDIENCE }}
    tailscale-tags: ${{ vars.TAILSCALE_TAGS }}
  secrets:
    services-token: ${{ secrets.SERVICES_PUBLISH_TOKEN }}
```

- `digest` is the successful push's root `sha256:` digest. `tags` is a newline-separated list of full `ghcr.io/owner/image:tag` references for one image, with no blank lines or duplicates. Do not infer tags, including `latest`. `version` is a positive decimal build number without leading zeros, not a semantic version.
- For Services to recognize the integration, use the capture step ID and artifact output shown above, and replace `main` with the repository's actual default branch if different. The producer job ID can differ; use it consistently in `needs` and the notification condition and input.
- Run capture only when the image was really published, not for dry runs, native-only runs, or a maintenance re-promotion of an older build. For a conditional step, explicitly check the push step's successful outcome and its actual publication gate. Keep native jobs out of `notify_services.needs` unless they are part of the image publication prerequisite; skipped native jobs alone must not block delivery. Restrict the publish job to trusted events and refs (for example, pushes to a protected branch). Do not pass publisher credentials to any PR-triggered job, including `pull_request_target`.
- To include `sourceRepositoryId`, set `SERVICES_PUBLISH_IDENTITY_VERSION: '1'` in the capture step's `env` **only after** the receiver accepts that optional field. The legacy schema is the default. The receiver must independently authorize every image and source; the optional ID is not proof of ownership.

## Trust and retry behavior

Capture writes one `published.json` containing the push metadata and GitHub caller provenance. The `artifact` output is exposed only after successful upload as `services-publish-<run-id>-<attempt>`, with no overwrite and 30-day retention. The notifier checks the name before downloading from the same workflow run, treats an archive digest mismatch as an error, and validates the envelope against the caller repository, SHA, ref, run ID, and the capture attempt encoded in the name. A previous attempt in the same run is allowed for a failed-job rerun; another run or a future attempt is not. Missing or expired artifacts fail closed. This validates run provenance, not the truth of a trusted producer's claims about the registry.

The notify job checks no caller code out. It joins Tailscale using workload identity federation and posts the retained JSON bytes to the configured HTTPS `/api/images/published` endpoint. Configure the identity provider to trust only the intended caller and workflow/ref claims; use a least-privilege tailnet tag and image-scoped publisher token. The token is passed only to the send step. No authentication data is stored in the artifact. Redirects are not followed; `accepted`, `duplicate`, and `stale` acknowledge delivery. Timeouts, selected network failures, HTTP 408/429, and HTTP 5xx receive bounded retries with the same bytes. A permanent rejection or malformed acknowledgement fails notification without undoing the image push. **Re-run failed jobs** to retry the original notification without republishing when the producer already succeeded.

## Native build workflows

Callers with their own build jobs can use the same pinned `actions/setup-native-android-v1` and `actions/setup-native-dotnet-v1` composites. Android supports `cache-disabled: 'true'`; .NET takes an optional `global-json-file` to preserve the caller's SDK selection. Windows builds pass the workspace-root `global.json` when present. In that case the composite reuses an installed SDK only when `dotnet --version` successfully resolves it under the file's SDK policy; otherwise it runs the pinned setup action. Callers without a file retain the .NET 10 setup default. These actions do not receive signing credentials or publish anything.

`actions/retain-native-artifact-v1` and `actions/restore-native-artifact-v1` each take `name` and `path`. Retain archives the already-verified staging directory for one day by default (override with `retention-days`) and fails on missing files; overwrite on rerun is enabled unless set to `'false'`. Restore downloads only the exact named artifact from the current run and treats a digest mismatch as fatal. Caller jobs still own all package and signer verification.

`build-android-v1.yml` (Ubuntu 24.04, Temurin 21, Android platform 36 and build-tools 36.0.0) and `build-windows-v1.yml` (Windows Server 2025, .NET SDK `10.0.x`) each provide one job. Both check out the caller's exact `github.sha` with full history and without persisting credentials. The caller owns triggers, build selection, version derivation, tests, package identity, packaging, verification and publication. The shared job only builds and uploads an Actions artifact.

```yaml
# Under jobs, after the caller's plan job; replace COMMON_COMMIT_SHA.
android:
  needs: plan
  if: needs.plan.outputs.android == 'true'
  uses: everyonesoftware/workflows-common/.github/workflows/build-android-v1.yml@COMMON_COMMIT_SHA
  permissions:
    contents: read
  with:
    build-script: scripts/build-android.sh
    version: ${{ needs.plan.outputs.version }}
    artifact-name: android-${{ github.sha }}
    artifact-path: dist/android

windows:
  needs: plan
  if: needs.plan.outputs.windows == 'true'
  uses: everyonesoftware/workflows-common/.github/workflows/build-windows-v1.yml@COMMON_COMMIT_SHA
  permissions:
    contents: read
  with:
    build-script: scripts/build-windows.ps1
    version: ${{ needs.plan.outputs.version }}
    artifact-name: windows-${{ github.sha }}
    artifact-path: dist/windows
```

Pin both calls to a reviewed full commit SHA. Each script runs from the caller repository root using Bash (`.sh`) or PowerShell (`.ps1`), with `RELEASE_VERSION` and `RELEASE_ARTIFACT_DIR` set from the inputs. Use literal workspace-relative paths with forward slashes and only letters, digits, underscores, dots and hyphens in path components (no leading dots, drive letters, or symlinks). `artifact-path` is a staging directory, not a file or glob. Stage only the files meant for handoff, and propagate native tool failures from the caller script. A missing directory or no uploadable files fails the job. Hidden files are excluded. A downstream caller job can download an artifact by its exact name, and a successful rerun can replace the same-named artifact in that run. The two build workflows and `release-v1.yml` default to one day; use `artifact-retention-days` only when you need a longer retry window, subject to repository policy. After expiration, rerun the build as well as publication. Published GitHub Release assets and separate Windows diagnostics are unaffected.

For signed Android packaging, set `signing-enabled: true` in the Android job's `with` and send the four secrets by name (do not use `secrets: inherit`):

```yaml
secrets:
  keystore-base64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
  keystore-password: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
  key-alias: ${{ secrets.ANDROID_KEY_ALIAS }}
  key-password: ${{ secrets.ANDROID_KEY_PASSWORD }}
```

The caller must restrict production signing to trusted workflow definitions and protected refs. The shared workflow rejects signing for events other than `push` and `workflow_dispatch`; it does not decide which refs to release. The shell sees `RELEASE_SIGNING_ENABLED` as `true` or `false` (default `false`). Only the signed script step receives `RELEASE_KEYSTORE_BASE64`, `RELEASE_KEYSTORE_PASSWORD`, `RELEASE_KEY_ALIAS` and `RELEASE_KEY_PASSWORD`; any empty value fails before the script runs. The caller script owns temporary key material and cleanup, APK signing and signer verification. Keep credentials and key files out of the staged directory. Do not publish outputs from unsigned jobs as production releases.

The Windows builder accepts optional `evidence-path` and `read-publications` inputs. Evidence is a separate literal workspace-relative directory, available to the script as `RELEASE_EVIDENCE_DIR`. If the script writes non-secret diagnostics there, the builder retains them as `<artifact-name>-evidence` for three days, only when the build fails; the evidence and production staging paths must not overlap. With `read-publications: true`, only the build step receives a read-only `GH_TOKEN`, and only on the exact default branch of a non-fork repository after a push or manual dispatch. Omit both inputs to retain the original build-only behavior.

## Native release workflow

`release-v1.yml` verifies the caller checkout, selects Android, Android TV, and/or Windows against their independently verified publication baselines, calls the native builders above, and publishes one full GitHub Release. Unchanged platforms keep their original version and download links; a build failure on any selected platform blocks the entire publication. If no platform is selected, verification still runs and no release is created.

```yaml
# .github/workflows/ci.yml in the app repository
name: Verify and release
on:
  push:
    branches: [main]
  workflow_dispatch:

permissions: {}

jobs:
  release:
    if: >-
      (github.event_name == 'push' || github.event_name == 'workflow_dispatch') &&
      github.ref == format('refs/heads/{0}', github.event.repository.default_branch) &&
      !github.event.repository.fork
    uses: everyonesoftware/workflows-common/.github/workflows/release-v1.yml@COMMON_COMMIT_SHA
    permissions:
      contents: write
    # With no `with` block, the config path is .github/release.json.
    secrets:
      keystore-base64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
      keystore-password: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
      key-alias: ${{ secrets.ANDROID_KEY_ALIAS }}
      key-password: ${{ secrets.ANDROID_KEY_PASSWORD }}
```

Replace `main` with the actual default branch and pin `COMMON_COMMIT_SHA` to a reviewed full SHA. If using a different config path, pass `with: { config: path/to/release.json }`. Omit `secrets` for Windows-only repositories; Android production builds require all four. The reusable workflow only builds and publishes on a non-fork caller's default-branch push or manual dispatch. Keep the default branch protected and review changes to the caller workflow, config, build scripts and hooks as release code. For `pull_request`, prefer running the same verification script in a separate read-only job. If you call this reusable workflow on `pull_request`, it verifies only, with no release token, no production builds and no publication; do not forward signing secrets for that event. Do not use `pull_request_target` to run untrusted verification.

Only publication has `contents: write`; planning and native build calls have `contents: read`. The reusable workflow queues overlapping runs from baseline discovery through publication in `native-release-v1-${{ github.repository }}`; the publish job also takes an explicit writer lock in `native-release-v1-writer-${{ github.repository }}`. Do not set either group in the calling workflow, and disable competing release writers at migration. A writer outside Actions does not honor these locks. Retain a single primary caller workflow: the version uses that caller's run number.

### Caller configuration and hooks

```json
{
  "schema": 1,
  "name": "Example App",
  "verify": "scripts/verify.sh",
  "platforms": {
    "android": {
      "label": "Android",
      "script": "scripts/build-android.sh",
      "path": "dist/android",
      "inputs": ["apps/android/", "scripts/verify-apk.mjs"],
      "prepare": "scripts/prepare-android.mjs"
    },
    "android-tv": {
      "label": "Android TV",
      "script": "scripts/build-android-tv.sh",
      "path": "dist/android-tv",
      "inputs": ["apps/android-tv/", "scripts/prepare-android-tv.mjs"],
      "prepare": "scripts/prepare-android-tv.mjs"
    },
    "windows": {
      "label": "Windows",
      "script": "scripts/build-windows.ps1",
      "path": "dist/windows",
      "evidencePath": "artifacts/native-smoke",
      "inputs": ["apps/windows/"],
      "baseline": "scripts/legacy-windows-baseline.mjs",
      "prepare": "scripts/prepare-windows.mjs"
    }
  },
  "sharedInputs": ["shared/"],
  "ignoredInputs": ["README.md", "docs/"],
  "versionOffset": 0,
  "androidOnlyTagSuffix": "-android"
}
```

- Include any nonempty subset of `android`, `android-tv`, and `windows`. `verify` is a Bash script; the native `script` and staging `path` follow the build contracts above. Android and Android TV reuse the same signed Android builder and signing secrets, but have separate scripts, staging directories, and publication records. Classify changed paths by literal file names or directory prefixes ending in `/`; unknown paths are shared. Declare platform-specific hooks and helper paths in that platform's `inputs` when changes should not select other platforms.
- The default version is `0.1.<run number>`. An optional `versionOffset` increases the run number for migrations. Set `"versionSource": "git-commit-count"` to use `0.1.<commit count>` instead. Both plan and publish count all commits reachable from the exact workflow source SHA, including merges and merged side branches. This mode requires full Git history and `versionOffset` must be zero or omitted. Confirm the next version exceeds your previous publications and its numeric component does not exceed 65534. The tag is `v<version>`, including for TV-only and combined releases. The only exception is `-android` when only `android` is selected and `androidOnlyTagSuffix` is configured.
- `baseline` is an optional Node `.mjs` migration hook for a platform's legacy publication. It runs during trusted planning with read-only `GH_TOKEN`. Print one JSON value to stdout: `null` for no publication, or `{ "version": "0.1.42", "sourceSha": "<full commit SHA>", "tag": "v0.1.42", "download": "Example-Setup.exe", "checksum": "Example-Setup.exe.sha256" }`. `checksum` is optional. Use only verified published artifacts as a baseline; do not use a workflow artifact, draft, or a bare tag as release evidence. Nonzero exit means discovery failed, not that there is no baseline. Neither verification nor preparation receives the release token.
- `prepare` is a Node `.mjs` hook run on Ubuntu. It receives `input directory`, `stage directory`, `version`, `source SHA`, and `tag` as five positional arguments. Verify the actual packages (signer, package or updater identity, version, provenance and checksums as applicable), then write only the intended public assets into the supplied stage directory. Print one JSON object `{ "download": "<asset basename>", "checksum": "<optional checksum asset basename>" }` on stdout; send diagnostics to stderr, never credentials. Central code handles release metadata, asset publication and readback; hooks must not publish or mutate remote releases. Android preparation has SDK build-tools 36.0.0 available.
- Native jobs retain `release-android-<sha>`, `release-android-tv-<sha>`, or `release-windows-<sha>` in the same run. Publish downloads only selected artifacts by exact name, verifies the artifact digest, and passes the platform its own directory outside the checkout. Staged basenames must be unique across the selected platforms. To publish a caller-owned manifest such as `build.android-tv.json`, write it to the stage directory; the shared publisher verifies and uploads it without adding it to the hook's JSON output or `release-index.json`. Production upload steps run only on successful builds. Optional Windows `evidencePath` enables `release-windows-<sha>-evidence` on failed builds, which is not consumed by publication. Do not stage diagnostic logs as public assets. This workflow enables read-only release access for the Windows build step so a caller can generate updater notes from prior publications.

Keep a permanent link to GitHub's Latest release in the app README; do not regenerate it from CI. The managed download table lives in the release description and links each platform to its original versioned assets.

Callers with a custom publisher can use the same Markdown renderer without adopting the v1 publisher or index schema. Pin `actions/release-notes-v1` to a full SHA and import its `module-path` output with Node.js. Call the exported `renderDescription({ repository, sections, downloads })` with verified data: each section has `label`, `version`, `sourceSha`, optional `previousSha`, and `commits` (`{ sha, subject }`); each download has `label`, `version`, `tag`, `download`, optional `checksum`, and optional `note`. Pass sections for changed platforms only, and download rows for every platform with verified public assets. The renderer only formats Markdown; verification, preservation of existing notes, and publication remain the caller's responsibility.

## Verification

Run `node --test tests/*.test.mjs` with Node.js 24 and PowerShell 7 (`pwsh` on `PATH`). The validation workflow runs the unit tests on PRs and pushes. On pushes and manual runs it also captures, uploads, downloads, and validates a simulated publication across jobs without checking out source in those jobs, accessing GHCR, joining a tailnet, or delivering a notification. This smoke test does not validate production federation or Services connectivity. A manual run also invokes both native reusable jobs with unsigned fixture scripts and verifies their downloaded artifacts against the caller SHA and version. It does not build or sign a production app.

The envelope validation and HTTP delivery implementation are adapted from the Services sender (`everyonesoftware/services`, `scripts/publish-notification.mjs`, commit `267899f7e6439d9e64942459280ef77115ef02c4`).

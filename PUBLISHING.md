# Publishing guide

This extension is configured for the Visual Studio Marketplace and ready to publish from your account.

- **Publisher ID:** `magnitude-vscode`
- **Repository:** <https://github.com/saurabhiam/magnitude-vscode>
- **Extension ID:** `magnitude-vscode.magnitude-vscode-provider`

The package metadata (`publisher`, `repository`, `bugs`, `homepage`, `icon`, `license`) is already set.

## 1. Verify locally

```bash
npm ci
npm test
npm run package
```

`npm run package` creates `magnitude-vscode-provider-0.1.0.vsix` using the `vsce` version pinned in `devDependencies`. Inspect the contents:

```bash
npx vsce ls --no-dependencies
```

The package contains only:

- `package.json`
- `README.md`, `CHANGELOG.md`, `LICENSE`
- `media/icon.png`
- compiled JavaScript and source maps under `out/` (excluding `out/test/`)

## 2. Install and smoke-test the VSIX

```bash
code --install-extension ./magnitude-vscode-provider-0.1.0.vsix
```

Or use VS Code Personal / Insiders:

```bash
"/Applications/Visual Studio Code - Personal.app/Contents/Resources/app/bin/code" \
  --install-extension ./magnitude-vscode-provider-0.1.0.vsix --force
```

Reload the window, open **Manage Models**, add a **Magnitude** provider group, and verify model discovery, chat, tool calling and **Magnitude: Show Server Status** against a running Magnitude server.

## 3. Push the repository

```bash
git add .
git commit -m "feat: initial Magnitude Copilot provider"
git push -u origin HEAD:main
```

The `origin` remote is already configured as <https://github.com/saurabhiam/magnitude-vscode.git>.

## 4. Configure Trusted Publishing

Confirm that the publisher ID `magnitude-vscode` exists at <https://marketplace.visualstudio.com/manage>. If you use a different publisher ID, update `"publisher"` in `package.json` and the extension ID in `README.md`.

Create a Trusted Publishing policy for the release workflow:

1. Open the **magnitude-vscode** publisher in the Marketplace management page.
2. Select **Trusted Publishing** → **Create**.
3. Use these values:
   - **Policy name:** `Release workflow`
   - **Repository owner:** `saurabhiam`
   - **Repository:** `magnitude-vscode`
   - **Workflow:** `publish.yml`
   - **Environment:** `production`
4. Select **Create**.

No PAT or `VSCE_PAT` secret is needed. The publish workflow requests a short-lived GitHub OIDC token and exchanges it for a temporary Marketplace credential.

The workflow declares `environment: production`, which must match the policy. Create the environment under **Settings → Environments** in GitHub if it does not exist. Add required reviewers there if you want the publish job to wait for approval.

Note: for a private repository, run the workflow within 48 hours of creating the policy. The first successful token exchange permanently activates the policy.

## 5. Publish

The publish workflow runs on any `v*` tag or can be started manually from GitHub Actions:

```bash
git tag v0.1.0
git push origin v0.1.0
```

Or open **Actions** → **Publish** → **Run workflow** and enter the tag (`v0.1.0`).

The workflow checks that the tag matches `package.json` version, runs `npm test`, and publishes with `npx vsce publish --oidc --no-dependencies`.

Future releases:

1. Bump `version` in `package.json` (for example `npm version patch`).
2. Add the release notes to `CHANGELOG.md`.
3. Commit and push the changes.
4. Push the matching tag, for example `git tag v0.1.1 && git push origin v0.1.1`.

The `vscode:prepublish` script compiles TypeScript before packaging.

## Optional: Open VSX

For VSCodium, Theia and other Open VSX consumers:

```bash
npx ovsx publish ./magnitude-vscode-provider-0.1.0.vsix -p "$OVSX_PAT"
```

## Pre-publish checklist

- [x] `publisher` set to `magnitude-vscode`
- [x] `repository`, `bugs` and `homepage` point at <https://github.com/saurabhiam/magnitude-vscode>
- [x] `media/icon.png` is present (128×128 PNG)
- [x] Version in `package.json` matches `CHANGELOG.md`
- [x] `npm test` passes
- [x] VSIX installed in VS Code Personal and smoke-tested against Magnitude
- [ ] Repository pushed to GitHub
- [ ] Publisher registered and Trusted Publishing policy created for `publish.yml`
- [ ] Release tag matches `package.json` version
- [ ] `npx vsce ls --no-dependencies` shows no tests, sources or `PUBLISHING.md`

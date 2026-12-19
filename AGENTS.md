# Project Guidelines

`uavvision/vscode-ocp-cad-viewer` is UAVision's fork of `bernhard-42/vscode-ocp-cad-viewer`: the VS Code extension
and Python `ocp_vscode` client for viewing CadQuery / build123d / OCP CAD models inside VS Code.

Agents work on a branch and never push, publish to the VS Code Marketplace / PyPI, or open a pull request without
the owner.

## Where things are

- `src/` — TypeScript VS Code extension (`extension.ts`, `controller.ts`, `viewer.ts`, `libraryManager.ts`,
  `statusManager.ts`, `state.ts`, `utils.ts`, `version.ts`, `system/`). Compiled to `out/` by `tsc -p ./`.
- `resources/` — webview HTML/CSS/icons loaded at runtime by the extension.
- `ocp_vscode/` — Python client package (`pyproject.toml`) that talks to the extension over localhost WebSocket.
- `tests/` — Python pytest suite (`make tests`, requires a CAD environment with `ocp_viewer_core` / `cadquery` /
  `build123d`).
- `package.json` — VS Code extension manifest. Uses `"publisher": "uavvision"` and
  `"displayName": "OCP CAD Viewer (UAVision)"` so the local fork installs as `uavvision.ocp-cad-viewer` and is
  never overwritten by VS Code Marketplace updates to `bernhard-42.ocp-cad-viewer`. All settings (`OcpCadViewer.*`),
  commands (`ocpCadViewer.*`), view IDs (`ocpCadHome`, `ocpCadStatus`, `ocpCadSetup`), and panel titles
  (`OCP CAD Viewer`) keep upstream names for full compatibility with existing user settings and `ocp_vscode`.

## Build & Install in VS Code

System Node on the dev machine is Ubuntu's Node 12; TypeScript 5.9 and `@vscode/vsce` require Node >= 20.
A user-level Node 22 LTS + Yarn 1.22.22 toolchain lives in `~/.local/share/node22/bin` and is picked up
automatically by `Makefile` and `scripts/check.sh`.

- Build the `.vsix` package: `make vsix`
- Build and replace the installed VS Code extension (uninstalls both `bernhard-42.ocp-cad-viewer` and
  `uavvision.ocp-cad-viewer`, then installs the built `.vsix`): `make install-vsix`
- After `make install-vsix`, reload the VS Code window (`Developer: Reload Window`) to activate the new build.

## Checks

- **Gate:** `scripts/check.sh` (supports `--if-changed`, `--hook`, `--full`).
  - Default checks: `package.json` validity and `"publisher": "uavvision"` guard, strict TypeScript compilation
    (`yarn run compile`), and Python syntax check (`python3 -m py_compile`) on `ocp_vscode/*.py`.
  - `--full` additionally builds and verifies the `.vsix` package via `./node_modules/.bin/vsce package --yarn`.
  - Runs from `.githooks/pre-commit` (`git config core.hooksPath .githooks`) and from the Claude Code `Stop` hook
    (`.claude/settings.json`).
- `scripts/viewer_contract.json`, `scripts/test_contract.cjs` — The one agreement with cad-studio (the engine): the
  `set_active_file` command and its two replies, the status with `cadStudioModel`, the panel's CLI calls, a review bundle
  and the MCP tool names its prompts use. The unit step runs the file against the real command server (a WebSocket), the
  controller, the panel with a recording CLI, the review view and the prompt text. The engine keeps the same bytes in
  `tests/contract/viewer_contract.json`; change both together. The test compares the two copies when the engine's checkout
  is present: a worktree `vscode-ocp-cad-viewer-worktrees/<item>` with `cad-studio-worktrees/<item>` (the same item name),
  a main checkout with the engine's main checkout next to it; otherwise the comparison is skipped, never failed. Once both sides hold the file, a contract change
  turns the gate of the side merged first red until the other side is merged. Not
  covered: how Python's `ocp_vscode` unwraps the status reply, and the replies of `catalog list` and `marketplace fetch`.
- Keep `src/version.ts`, `package.json`, `pyproject.toml`, and `ocp_vscode/__init__.py` major.minor versions aligned
  (`extension.ts` checks `ocp_vscode` against `src/version.ts`).

## Workflow

- Enable the pre-commit hook once per clone: `git config core.hooksPath .githooks`.
- When merging upstream `bernhard-42/vscode-ocp-cad-viewer` changes, preserve `"publisher": "uavvision"` in
  `package.json` and the `uavvision` repository URLs; the gate enforces the publisher check.
- Review agents are in `.claude/agents/`. They are copies; the master files are in the `agentic-dev` repo, so
  change them there.

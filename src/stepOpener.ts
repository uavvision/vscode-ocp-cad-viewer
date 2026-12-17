/*
   STEP / Assembly opener, CustomReadonlyEditorProvider, and AI selection context bridge
   for UAVision's OCP CAD Viewer fork.
*/

import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import * as output from "./output";
import { OCPCADController } from "./controller";

const execFileAsync = promisify(execFile);

export const STEP_VIEW_TYPE = "ocpCadViewer.stepPreview";

export function resolveCadStudioCli(): string {
    const configured = vscode.workspace
        .getConfiguration("OcpCadViewer.studio")
        .get<string>("cliPath", "")
        .trim();
    if (configured && fs.existsSync(configured)) {
        return configured;
    }

    const candidates: string[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        candidates.push(path.join(folder.uri.fsPath, ".venv", "bin", "cad-studio"));
        candidates.push(
            path.join(folder.uri.fsPath, "..", "cad-studio", ".venv", "bin", "cad-studio")
        );
    }
    candidates.push(
        path.join(os.homedir(), "Code", "Projects", "cad-studio", ".venv", "bin", "cad-studio")
    );

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return "cad-studio";
}

export async function openCadFileInViewer(
    uri: vscode.Uri | undefined,
    getController: () => OCPCADController | undefined
): Promise<void> {
    const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!targetUri) {
        vscode.window.showWarningMessage("No STEP or *.assembly.yaml file selected.");
        return;
    }

    let controller = getController();
    const wasStarted = controller?.isStarted() ?? false;
    if (!wasStarted) {
        await vscode.commands.executeCommand("ocpCadViewer.ocpCadViewer");
        controller = getController();
        // Give the webview a brief moment to complete its initial handshake
        await new Promise((resolve) => setTimeout(resolve, 600));
    }

    if (!controller || !controller.isStarted()) {
        vscode.window.showErrorMessage("OCP CAD Viewer failed to start.");
        return;
    }

    const filePath = targetUri.fsPath;
    controller.setActiveFile(filePath);
    const cli = resolveCadStudioCli();
    const args = ["show", filePath, "--port", String(controller.port), "--reset-camera", "ISO"];
    output.info(`stepOpener: running ${cli} ${args.join(" ")}`);

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: `Loading ${path.basename(filePath)} in OCP CAD Viewer...`,
            cancellable: false
        },
        async () => {
            try {
                const { stdout, stderr } = await execFileAsync(cli, args, {
                    maxBuffer: 16 * 1024 * 1024
                });
                if (stdout.trim()) {
                    output.debug(`stepOpener stdout: ${stdout.trim()}`);
                }
                if (stderr.trim()) {
                    output.debug(`stepOpener stderr: ${stderr.trim()}`);
                }
            } catch (err: any) {
                const detail = err?.stderr || err?.message || String(err);
                output.error(`stepOpener failed: ${detail}`);
                vscode.window.showErrorMessage(
                    `Failed to open ${path.basename(filePath)} via cad-studio (${cli}): ${detail}`
                );
            }
        }
    );
}

export async function copySelectionForAi(controller: OCPCADController | undefined): Promise<void> {
    if (!controller || !controller.isStarted()) {
        vscode.window.showWarningMessage("OCP CAD Viewer is not running.");
        return;
    }
    const ctx = controller.getSelectionContext();
    const lines = ["```json", JSON.stringify(ctx, null, 2), "```"];
    await vscode.env.clipboard.writeText(lines.join("\n"));
    const summary =
        ctx.selectedShapeIDs.length > 0
            ? `${ctx.selectedShapeIDs.length} selected shape(s)`
            : ctx.activeFile
              ? path.basename(ctx.activeFile)
              : `port ${ctx.port}`;
    vscode.window.showInformationMessage(`Copied 3D CAD context for AI chat (${summary}).`);
}

class StepDocument implements vscode.CustomDocument {
    constructor(public readonly uri: vscode.Uri) {}
    dispose(): void {}
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export class StepCustomEditorProvider implements vscode.CustomReadonlyEditorProvider<StepDocument> {
    constructor(private readonly getController: () => OCPCADController | undefined) {}

    openCustomDocument(uri: vscode.Uri): StepDocument {
        return new StepDocument(uri);
    }

    async resolveCustomEditor(
        document: StepDocument,
        webviewPanel: vscode.WebviewPanel
    ): Promise<void> {
        webviewPanel.webview.options = { enableScripts: true };
        const fileName = path.basename(document.uri.fsPath);
        const safePath = escapeHtml(document.uri.fsPath);
        const safeName = escapeHtml(fileName);

        webviewPanel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 20px; line-height: 1.5; }
  code { background: var(--vscode-textCodeBlock-background); padding: 2px 6px; border-radius: 3px; }
  .actions { display: flex; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
  button {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border: none; padding: 6px 12px; border-radius: 3px; cursor: pointer;
  }
  button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
</style>
</head>
<body>
  <h2>${safeName}</h2>
  <p>File: <code>${safePath}</code></p>
  <p>Sent to the <strong>OCP CAD Viewer</strong> 3D panel. Select any part or face in 3D, then ask your AI chat to inspect, compare catalog proposals, swap devices, or check clearances.</p>
  <div class="actions">
    <button id="reload">Re-send to 3D Viewer</button>
    <button id="copy" class="secondary">Copy 3D Selection for AI Chat</button>
    <button id="raw" class="secondary">Open Raw STEP Text</button>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById("reload").addEventListener("click", () => vscode.postMessage({ cmd: "reload" }));
    document.getElementById("copy").addEventListener("click", () => vscode.postMessage({ cmd: "copy" }));
    document.getElementById("raw").addEventListener("click", () => vscode.postMessage({ cmd: "raw" }));
  </script>
</body>
</html>`;

        webviewPanel.webview.onDidReceiveMessage(async (msg) => {
            if (msg.cmd === "reload") {
                await openCadFileInViewer(document.uri, this.getController);
            } else if (msg.cmd === "copy") {
                await copySelectionForAi(this.getController());
            } else if (msg.cmd === "raw") {
                await vscode.commands.executeCommand("vscode.openWith", document.uri, "default");
            }
        });

        await openCadFileInViewer(document.uri, this.getController);
    }
}

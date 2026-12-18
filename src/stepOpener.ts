/*
   STEP / Assembly opener, CustomReadonlyEditorProvider, and AI selection context bridge
   for UAVision's OCP CAD Viewer fork.
*/

import * as vscode from "vscode";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import * as output from "./output";
import { OCPCADController } from "./controller";
import { AI_STUDIO_VIEW_ID, AiStudioViewProvider } from "./aiStudioPanel";

const execFileAsync = promisify(execFile);

export const STEP_VIEW_TYPE = "ocpCadViewer.stepPreview";

export function resolveCadStudioCli(
    configuredPath?: string,
    workspacePaths?: string[],
    existsFn: (p: string) => boolean = fs.existsSync
): string {
    const configured = (
        configuredPath !== undefined
            ? configuredPath
            : vscode.workspace
                  .getConfiguration("OcpCadViewer.studio")
                  .get<string>("cliPath", "")
    ).trim();

    if (configured) {
        if (!existsFn(configured)) {
            throw new Error(
                `Configured OcpCadViewer.studio.cliPath does not exist: ${configured}`
            );
        }
        return configured;
    }

    const roots =
        workspacePaths ?? (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    for (const root of roots) {
        const direct = path.join(root, ".venv", "bin", "cad-studio");
        if (existsFn(direct)) {
            return direct;
        }
        const sibling = path.join(root, "..", "cad-studio", ".venv", "bin", "cad-studio");
        if (existsFn(sibling)) {
            return sibling;
        }
    }
    return "cad-studio";
}

export function formatSelectionContext(ctx: {
    activeFile?: string;
    selectedShapeIDs: string[];
    selectedText: string;
    port: number;
}): string {
    return ["```json", JSON.stringify(ctx, null, 2), "```"].join("\n");
}

export function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function buildStepPreviewHtml(
    filePath: string,
    cspSource: string,
    nonce: string
): string {
    const safeName = escapeHtml(path.basename(filePath));
    const safePath = escapeHtml(filePath);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src ${cspSource};" />
<style nonce="${nonce}">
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
    <button id="aiStudio" class="secondary">Open AI Review &amp; Edit Panel</button>
    <button id="copy" class="secondary">Copy 3D Selection for AI Chat</button>
    <button id="raw" class="secondary">Open Raw STEP Text</button>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById("reload").addEventListener("click", () => vscode.postMessage({ cmd: "reload" }));
    document.getElementById("aiStudio").addEventListener("click", () => vscode.postMessage({ cmd: "aiStudio" }));
    document.getElementById("copy").addEventListener("click", () => vscode.postMessage({ cmd: "copy" }));
    document.getElementById("raw").addEventListener("click", () => vscode.postMessage({ cmd: "raw" }));
  </script>
</body>
</html>`;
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

    let cli: string;
    try {
        cli = resolveCadStudioCli();
    } catch (err: any) {
        vscode.window.showErrorMessage(err?.message ?? String(err));
        return;
    }

    let controller = getController();
    const wasStarted = controller?.isStarted() ?? false;
    if (!wasStarted) {
        await vscode.commands.executeCommand("ocpCadViewer.ocpCadViewer");
        controller = getController();
    }
    if (controller) {
        await controller.waitForReady(5000);
    }

    if (!controller || !controller.isStarted()) {
        vscode.window.showErrorMessage("OCP CAD Viewer failed to start.");
        return;
    }

    const filePath = targetUri.fsPath;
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
                // cad-studio has named the file itself, with its resolved path; this is for an older cad-studio.
                if (!controller!.activeFile) {
                    controller!.setActiveFile(filePath);
                }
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
    await vscode.env.clipboard.writeText(formatSelectionContext(ctx));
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
        const nonce = crypto.randomBytes(16).toString("base64");
        webviewPanel.webview.html = buildStepPreviewHtml(
            document.uri.fsPath,
            webviewPanel.webview.cspSource,
            nonce
        );

        webviewPanel.webview.onDidReceiveMessage(async (msg) => {
            if (msg.cmd === "reload") {
                await openCadFileInViewer(document.uri, this.getController);
            } else if (msg.cmd === "aiStudio") {
                await vscode.commands.executeCommand("ocpCadViewer.openAiStudio");
            } else if (msg.cmd === "copy") {
                await copySelectionForAi(this.getController());
            } else if (msg.cmd === "raw") {
                await vscode.commands.executeCommand("vscode.openWith", document.uri, "default");
            }
        });

        await openCadFileInViewer(document.uri, this.getController);
    }
}

export function registerStepIntegration(
    context: vscode.ExtensionContext,
    getController: () => OCPCADController | undefined
): void {
    const aiStudioProvider = new AiStudioViewProvider(getController, () => resolveCadStudioCli());
    context.subscriptions.push(
        aiStudioProvider,
        vscode.window.registerWebviewViewProvider(AI_STUDIO_VIEW_ID, aiStudioProvider, {
            webviewOptions: { retainContextWhenHidden: true }
        }),
        vscode.commands.registerCommand("ocpCadViewer.openStepFile", async (uri?: vscode.Uri) => {
            await openCadFileInViewer(uri, getController);
        }),
        vscode.commands.registerCommand("ocpCadViewer.copySelectionForAi", async () => {
            await copySelectionForAi(getController());
        }),
        vscode.commands.registerCommand("ocpCadViewer.openAiStudio", async () => {
            await vscode.commands.executeCommand(`${AI_STUDIO_VIEW_ID}.focus`);
        }),
        vscode.window.registerCustomEditorProvider(
            STEP_VIEW_TYPE,
            new StepCustomEditorProvider(getController),
            { supportsMultipleEditorsPerDocument: false }
        )
    );
}

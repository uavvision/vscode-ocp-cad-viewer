/*
   AI Review & Marketplace Component Prompt sidebar panel for UAVision's OCP CAD Viewer fork.
*/

import * as vscode from "vscode";
import * as crypto from "crypto";
import * as path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import * as output from "./output";
import { OCPCADController, SelectionContext } from "./controller";
import { buildAiStudioHtml } from "./aiStudioHtml";
import { describeReview, summarizeReview } from "./aiReviewView";
import { FileStamp, sameStamp, stampOf } from "./fileStamp";
import { buildClaudeLink, CLAUDE_CODE_EXTENSION_ID } from "./aiPromptLink";

export { buildAiStudioHtml };

const execFileAsync = promisify(execFile);

export const AI_STUDIO_VIEW_ID = "ocpCadAiStudio";

export type PromptAction = "review" | "replace" | "place" | "compare" | "custom";

export interface MarketplacePreview {
    url?: string;
    marketplace?: string;
    sku?: string;
    mpn?: string;
    title?: string;
    price_usd?: number | null;
    extracted_bbox_mm?: number[] | null;
    extracted_mass_g?: number | null;
    cad_url?: string;
    fetch_status?: string;
    fetch_error?: string;
}

export interface PromptPacketInput {
    action: PromptAction;
    prompt: string;
    context: SelectionContext;
    componentRef?: string;
    marketplacePreview?: MarketplacePreview | null;
    reviewSummary?: Record<string, unknown> | null;
}

const ACTION_TOOL_HINTS: Record<PromptAction, string> = {
    review:
        "Use `review_selected_element`, `inspect_part`, and `check_assembly_clearances` on `ocp-cad-studio` MCP to review fit, clearances, and candidate replacements.",
    replace:
        "Use `replace_with_marketplace_part` (or `ingest_marketplace_component` + `replace_part`) on `ocp-cad-studio` MCP, then verify clearances and return updated BOM with marketplace links.",
    place:
        "Use `place_marketplace_part` (or `inspect_part` + `place_part`) on `ocp-cad-studio` MCP, then verify clearances and push the updated 3D assembly to the viewer.",
    compare:
        "Use `search_catalog`, `fetch_marketplace_part`, and `compare_proposals` on `ocp-cad-studio` MCP to compare candidate components against the selected element envelope.",
    custom:
        "Use the `ocp-cad-studio` MCP tools (`review_selected_element`, `replace_with_marketplace_part`, `place_marketplace_part`, `move_part`, `add_review_note`, `get_bom_summary`) to inspect and edit the active assembly."
};

export function buildAiPromptPacket(input: PromptPacketInput): string {
    const lines: string[] = [];
    const userPrompt = input.prompt.trim();
    const sel = input.context.selectedShapeIDs;
    const primarySel = sel.length > 0 ? sel[0] : "(none selected)";

    // Starts with a word: Claude Code treats a prompt that begins with "/" (as viewer IDs do) as a command.
    lines.push("CAD request from the OCP viewer panel:");
    if (userPrompt) {
        lines.push(userPrompt);
    } else {
        lines.push(`Action: ${input.action} on ${primarySel}`);
    }

    lines.push("");
    lines.push("### 3D CAD Context (`ocp-cad-studio`)");
    const ctxPayload: Record<string, unknown> = {
        action: input.action,
        activeFile: input.context.activeFile ?? null,
        selectedShapeIDs: sel,
        selectedText: input.context.selectedText,
        viewerPort: input.context.port
    };
    const shown = input.context.cadStudioModel;
    const stateKnown = sel.length > 0 && shown !== undefined && shown.path === input.context.activeFile;
    if (stateKnown) {
        ctxPayload.viewState = shown.state;
    }
    if (input.componentRef && input.componentRef.trim()) {
        ctxPayload.componentReference = input.componentRef.trim();
    }
    if (input.marketplacePreview) {
        ctxPayload.marketplaceMetadata = input.marketplacePreview;
    }
    if (input.reviewSummary) {
        ctxPayload.elementSummary = input.reviewSummary;
    }
    lines.push("```json");
    lines.push(JSON.stringify(ctxPayload, null, 2));
    lines.push("```");
    lines.push("");
    lines.push(`> ${ACTION_TOOL_HINTS[input.action] ?? ACTION_TOOL_HINTS.custom}`);
    if (stateKnown) {
        // Every edit renumbers repeated names, so a viewer ID is good only until the first one.
        lines.push(
            "> The selected IDs belong to `viewState`. Before the first edit, turn all of them into stable IDs with " +
                "`resolve_ids` (pass `view_state`), and use only stable IDs in edits."
        );
    }
    return lines.join("\n");
}

export function contextKey(ctx: SelectionContext): string {
    return JSON.stringify([ctx.activeFile ?? "", ctx.cadStudioModel ?? null, ctx.selectedShapeIDs]);
}

/**
 * What gives a clicked ID its meaning: the numbering of repeated names and the state on screen. The engine refuses an
 * ID of another state. Known only for a model that cad-studio pushed; for any other model nothing is claimed, and the
 * engine refuses an ID that could mean two parts.
 */
export function shownModelArgs(ctx: SelectionContext): string[] {
    const shown = ctx.cadStudioModel;
    if (!shown || shown.path !== ctx.activeFile) {
        return [];
    }
    return ["--python-enumeration", shown.pythonEnumeration ? "on" : "off", "--view-state", shown.state];
}

export function isAllowedExternalUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw.trim());
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

export class AiStudioViewProvider implements vscode.WebviewViewProvider {
    private view: vscode.WebviewView | undefined;
    private readonly disposables: vscode.Disposable[] = [];

    constructor(
        private readonly getController: () => OCPCADController | undefined,
        private readonly resolveCli: () => string
    ) {
        this.disposables.push(
            OCPCADController.onDidChangeContext((ctx) => {
                this.showContext(ctx);
            }),
            OCPCADController.onDidReceiveModel(() => this.onNewModel())
        );
    }

    public dispose(): void {
        while (this.disposables.length > 0) {
            this.disposables.pop()?.dispose();
        }
    }

    public resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        const nonce = crypto.randomBytes(16).toString("base64");
        webviewView.webview.html = buildAiStudioHtml(webviewView.webview.cspSource, nonce);

        webviewView.webview.onDidReceiveMessage(async (msg) => {
            await this.handleMessage(msg);
        });
    }

    private postMessage(payload: unknown): void {
        this.view?.webview.postMessage(payload);
    }

    private currentContext(): SelectionContext {
        const controller = this.getController();
        if (controller && controller.isStarted()) {
            return controller.getSelectionContext();
        }
        return {
            activeFile: controller?.activeFile,
            selectedShapeIDs: [],
            selectedText: "",
            port: controller?.port ?? 3939
        };
    }

    private async runCadStudioJson(args: string[]): Promise<any> {
        const cli = this.resolveCli();
        output.debug(`aiStudio: running ${cli} ${args.join(" ")}`);
        const { stdout } = await execFileAsync(cli, args, { maxBuffer: 16 * 1024 * 1024 });
        return JSON.parse(stdout);
    }

    private async runCadStudioText(args: string[]): Promise<string> {
        const cli = this.resolveCli();
        output.debug(`aiStudio: running ${cli} ${args.join(" ")}`);
        const { stdout } = await execFileAsync(cli, args, { maxBuffer: 16 * 1024 * 1024 });
        return stdout;
    }

    /** The review belongs to one file and selection; any other context clears it. */
    private showContext(ctx: SelectionContext): void {
        this.postMessage({ type: "context", context: ctx });
        if (this.review && this.review.key !== contextKey(ctx)) {
            this.clearReview();
        }
    }

    /** A new model arrived: the review and a running inspection are about an older one. */
    private onNewModel(): void {
        const had = this.review !== undefined || this.running;
        this.inspectSeq++;
        this.running = false;
        this.clearReview();
        this.postMessage({ type: "busy", on: false });
        if (had) {
            this.postMessage({ type: "status", message: "A new model is shown, inspect again." });
        }
    }

    /** The review still describes what is on screen: same file and selection, file unchanged on disk. */
    private reviewIsCurrent(): boolean {
        const ctx = this.currentContext();
        return (
            this.review !== undefined &&
            this.review.key === contextKey(ctx) &&
            sameStamp(this.review.stamp, stampOf(ctx.activeFile))
        );
    }

    private resendReview(): void {
        if (this.review && this.reviewIsCurrent()) {
            this.postMessage({ type: "review", bundle: this.review.bundle, view: describeReview(this.review.bundle) });
        } else {
            this.clearReview();
        }
    }

    private clearReview(): void {
        this.review = undefined;
        this.postMessage({ type: "review", bundle: null, view: null });
    }

    private async refreshState(): Promise<void> {
        this.showContext(this.currentContext());
        try {
            const parts = await this.runCadStudioJson(["catalog", "list"]);
            this.postMessage({ type: "catalog", parts });
        } catch (err: any) {
            output.debug(`aiStudio catalog list skipped: ${err?.message ?? err}`);
        }
    }

    private inspectSeq = 0;
    private review: { key: string; stamp: FileStamp | undefined; bundle: any } | undefined;
    private running = false;

    private async handleInspectSelected(): Promise<void> {
        const ctx = this.currentContext();
        if (!ctx.activeFile) {
            this.postMessage({ type: "status", message: "Open a STEP or *.assembly.yaml file first." });
            return;
        }
        const args = ["review", ctx.activeFile];
        if (ctx.selectedShapeIDs.length > 0) {
            args.push("--part", ctx.selectedShapeIDs[0]);
            args.push(...shownModelArgs(ctx));
        }
        // Only the answer to the latest click, for the file and selection still current, may reach the panel.
        const seq = ++this.inspectSeq;
        const key = contextKey(ctx);
        const stamp = stampOf(ctx.activeFile);
        const current = () =>
            seq === this.inspectSeq &&
            contextKey(this.currentContext()) === key &&
            sameStamp(stamp, stampOf(ctx.activeFile));
        this.running = true;
        this.clearReview();
        const target = ctx.selectedShapeIDs[0] ?? path.basename(ctx.activeFile);
        this.postMessage({ type: "busy", on: true, message: `Inspecting ${target}...` });
        try {
            const bundle = await this.runCadStudioJson(args);
            if (!current()) {
                this.dropAnswer(seq);
                return;
            }
            this.running = false;
            this.review = { key, stamp, bundle };
            this.postMessage({ type: "busy", on: false });
            this.postMessage({ type: "review", bundle, view: describeReview(bundle) });
        } catch (err: any) {
            if (!current()) {
                this.dropAnswer(seq);
                return;
            }
            const msg = err?.stderr || err?.message || String(err);
            this.running = false;
            this.postMessage({ type: "busy", on: false });
            this.postMessage({ type: "status", message: `Inspect failed: ${msg}` });
        }
    }

    /** An answer for an old click or selection is dropped; the busy line goes only if no newer inspection runs. */
    private dropAnswer(seq: number): void {
        if (seq === this.inspectSeq) {
            this.running = false;
            this.postMessage({ type: "busy", on: false });
            this.postMessage({ type: "status", message: "Selection or file changed, inspect again." });
        }
    }

    private async handleFetchMarketplace(url: string): Promise<void> {
        if (!isAllowedExternalUrl(url)) {
            this.postMessage({ type: "status", message: "Enter a valid http(s) marketplace URL." });
            return;
        }
        try {
            const draft = await this.runCadStudioJson(["marketplace", "fetch", url.trim()]);
            this.postMessage({ type: "marketplacePreview", draft });
        } catch (err: any) {
            const msg = err?.stderr || err?.message || String(err);
            this.postMessage({ type: "status", message: `Fetch failed: ${msg}` });
        }
    }

    private async handleCopyBom(): Promise<void> {
        const ctx = this.currentContext();
        if (!ctx.activeFile || !/\.ya?ml$/i.test(ctx.activeFile)) {
            this.postMessage({
                type: "status",
                message: "BOM requires an active *.assembly.yaml recipe."
            });
            return;
        }
        try {
            const md = await this.runCadStudioText(["bom", ctx.activeFile, "--format", "markdown"]);
            await vscode.env.clipboard.writeText(md);
            this.postMessage({ type: "status", message: "Copied Markdown BOM with marketplace links." });
            vscode.window.showInformationMessage("Copied Markdown BOM with marketplace links.");
        } catch (err: any) {
            const msg = err?.stderr || err?.message || String(err);
            this.postMessage({ type: "status", message: `BOM failed: ${msg}` });
        }
    }

    private async handlePinNote(payload: any): Promise<void> {
        const ctx = this.currentContext();
        if (!ctx.activeFile || !/\.ya?ml$/i.test(ctx.activeFile)) {
            this.postMessage({
                type: "status",
                message: "Pinning notes requires an active *.assembly.yaml recipe."
            });
            return;
        }
        const comment = String(payload?.prompt ?? "").trim();
        if (!comment) {
            this.postMessage({ type: "status", message: "Enter a note or prompt first." });
            return;
        }
        // A note belongs to a part; the engine knows no part by the name of the file.
        const target = ctx.selectedShapeIDs[0];
        if (!target) {
            this.postMessage({ type: "status", message: "Select a part first, then pin the note." });
            return;
        }
        const args = ["note", "add", ctx.activeFile, "--target", target, "--comment", comment];
        args.push(...shownModelArgs(ctx));
        const ref = String(payload?.componentRef ?? "").trim();
        if (ref && isAllowedExternalUrl(ref)) {
            args.push("--ref-url", ref);
        }
        try {
            const note = await this.runCadStudioJson(args);
            this.postMessage({ type: "status", message: `Pinned ${note.id} on ${target}.` });
            await this.handleInspectSelected();
        } catch (err: any) {
            const msg = err?.stderr || err?.message || String(err);
            this.postMessage({ type: "status", message: `Pin note failed: ${msg}` });
        }
    }

    /** The review goes into a prompt only while its file and selection are the current ones. */
    private reviewSummaryForCurrent(): Record<string, unknown> | null {
        if (!this.review) {
            return null;
        }
        if (!this.reviewIsCurrent()) {
            this.clearReview();
            return null;
        }
        return summarizeReview(this.review.bundle);
    }

    private claudeCodeInstalled(): boolean {
        return vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION_ID) !== undefined;
    }

    private async handleDispatchPrompt(payload: any, openChat: boolean): Promise<void> {
        const packet = buildAiPromptPacket({
            action: (payload?.action as PromptAction) || "custom",
            prompt: String(payload?.prompt ?? ""),
            context: this.currentContext(),
            componentRef: String(payload?.componentRef ?? ""),
            marketplacePreview: payload?.marketplacePreview ?? null,
            reviewSummary: this.reviewSummaryForCurrent()
        });
        await vscode.env.clipboard.writeText(packet);
        let message = "Copied the prompt to the clipboard.";
        if (openChat) {
            message = await this.openClaudeCode(packet);
        }
        this.postMessage({ type: "status", message });
        vscode.window.showInformationMessage(message);
    }

    /** Opens Claude Code through its link; the answer says what was asked, not that the text arrived. */
    private async openClaudeCode(packet: string): Promise<string> {
        if (!this.claudeCodeInstalled()) {
            return "Claude Code extension (anthropic.claude-code) is not installed. The prompt is copied to the clipboard.";
        }
        const link = buildClaudeLink(vscode.Uri, vscode.env.uriScheme, packet);
        let opened = false;
        try {
            opened = await vscode.env.openExternal(link.uri as vscode.Uri);
        } catch (err: any) {
            output.debug(`aiStudio: opening Claude Code failed: ${err?.message ?? err}`);
        }
        if (!opened) {
            return "Could not open the Claude Code link. The prompt is copied to the clipboard: paste it.";
        }
        if (link.kind === "empty") {
            return `Prompt too long for a link (${link.length} characters): opened Claude Code without it. Paste it from the clipboard.`;
        }
        return "Asked Claude Code to open with the prompt, and copied the prompt to the clipboard. Check that the text is in the message box; if not, paste it.";
    }

    private async handleMessage(msg: any): Promise<void> {
        switch (msg?.cmd) {
            case "ready":
                await this.refreshState();
                this.resendReview();
                break;
            case "refresh":
                await this.refreshState();
                break;
            case "inspectSelected":
                await this.handleInspectSelected();
                break;
            case "fetchMarketplace":
                await this.handleFetchMarketplace(String(msg.url ?? ""));
                break;
            case "copyBom":
                await this.handleCopyBom();
                break;
            case "pinNote":
                await this.handlePinNote(msg.payload);
                break;
            case "sendToChat":
                await this.handleDispatchPrompt(msg.payload, true);
                break;
            case "copyPrompt":
                await this.handleDispatchPrompt(msg.payload, false);
                break;
            case "openExternal":
                if (typeof msg.url === "string" && isAllowedExternalUrl(msg.url)) {
                    await vscode.env.openExternal(vscode.Uri.parse(msg.url.trim()));
                }
                break;
        }
    }
}

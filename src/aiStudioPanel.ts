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
    reviewSummary?: {
        bbox_size?: number[];
        face_count?: number;
        installed_part_id?: string;
        collision_count?: number;
    } | null;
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
    return lines.join("\n");
}

export function isAllowedExternalUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw.trim());
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

export function buildAiStudioHtml(cspSource: string, nonce: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src ${cspSource};" />
<style nonce="${nonce}">
  body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    padding: 10px;
    margin: 0;
  }
  .section {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    border-radius: 4px;
    padding: 8px;
    margin-bottom: 10px;
  }
  .section h3 {
    margin: 0 0 6px 0;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    opacity: 0.85;
  }
  .mono {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
    word-break: break-all;
  }
  .muted { opacity: 0.75; font-size: 11px; }
  .row { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; align-items: center; }
  input[type="text"], select, textarea {
    width: 100%;
    box-sizing: border-box;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 3px;
    padding: 5px 6px;
    font-family: inherit;
    font-size: 12px;
  }
  textarea { min-height: 70px; resize: vertical; }
  button {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border: none;
    border-radius: 3px;
    padding: 5px 9px;
    cursor: pointer;
    font-size: 11px;
  }
  button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  button:disabled { opacity: 0.5; cursor: default; }
  .pill {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 10px;
    font-size: 10px;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
    margin-right: 4px;
  }
  .pill.warn { background: #a86400; color: #fff; }
  .pill.err { background: #b42318; color: #fff; }
  .pill.ok { background: #1d6f42; color: #fff; }
  .box {
    margin-top: 6px;
    padding: 6px;
    border-radius: 3px;
    background: var(--vscode-textCodeBlock-background);
    font-size: 11px;
    line-height: 1.45;
  }
  a.ext-link {
    color: var(--vscode-textLink-foreground);
    cursor: pointer;
    text-decoration: underline;
  }
  .status-line {
    font-size: 11px;
    min-height: 16px;
    margin-top: 4px;
    opacity: 0.85;
  }
</style>
</head>
<body>
  <div class="section">
    <h3>Active 3D Selection</h3>
    <div id="activeFile" class="mono muted">No active STEP / assembly file</div>
    <div id="selectionInfo" class="mono" style="margin-top:4px;">Click a part or face in 3D viewer</div>
    <div class="row">
      <button id="btnInspect">Inspect Element</button>
      <button id="btnRefresh" class="secondary">Refresh</button>
      <button id="btnBom" class="secondary">Copy BOM</button>
    </div>
    <div id="inspectBox" class="box" style="display:none;"></div>
  </div>

  <div class="section">
    <h3>Marketplace / Catalog Reference</h3>
    <input id="refInput" type="text" placeholder="Paste marketplace URL (DigiKey, McMaster, SIYI, AliExpress...) or MPN / part_id" />
    <div class="row">
      <button id="btnFetchRef" class="secondary">Fetch URL</button>
      <select id="catalogSelect" style="flex:1; min-width:120px;">
        <option value="">-- Pick curated catalog part --</option>
      </select>
    </div>
    <div id="refBox" class="box" style="display:none;"></div>
  </div>

  <div class="section">
    <h3>AI Review &amp; Edit Prompt</h3>
    <select id="actionSelect">
      <option value="replace">Replace selected element with component</option>
      <option value="review">Review selected element (fit, clearances, alternatives)</option>
      <option value="place">Place component on selected face</option>
      <option value="compare">Compare marketplace / catalog alternatives</option>
      <option value="custom">Custom AI edit prompt</option>
    </select>
    <div style="margin-top:6px;">
      <textarea id="promptInput" placeholder="e.g. Replace selected camera with this SIYI A8 Mini link, check nose bay clearance, and update BOM with purchase links."></textarea>
    </div>
    <div class="row">
      <button id="btnSendChat">Send to AI Chat</button>
      <button id="btnCopyPrompt" class="secondary">Copy Prompt</button>
      <button id="btnPinNote" class="secondary">Pin Note</button>
    </div>
    <div id="statusLine" class="status-line"></div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let currentContext = { activeFile: null, selectedShapeIDs: [], selectedText: "", port: 3939 };
    let currentPreview = null;
    let currentReview = null;

    const el = (id) => document.getElementById(id);

    function setStatus(msg) {
      el("statusLine").textContent = msg || "";
    }

    function clearEl(node) {
      while (node.firstChild) node.removeChild(node.firstChild);
    }

    function addLine(parent, label, value, isMono) {
      const div = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = label + ": ";
      div.appendChild(strong);
      const span = document.createElement("span");
      span.textContent = value;
      if (isMono) span.className = "mono";
      div.appendChild(span);
      parent.appendChild(div);
    }

    function addLink(parent, label, url) {
      const div = document.createElement("div");
      const a = document.createElement("a");
      a.className = "ext-link";
      a.textContent = label;
      a.addEventListener("click", () => vscode.postMessage({ cmd: "openExternal", url }));
      div.appendChild(a);
      parent.appendChild(div);
    }

    function renderContext(ctx) {
      currentContext = ctx || currentContext;
      const af = el("activeFile");
      af.textContent = currentContext.activeFile ? currentContext.activeFile : "No active STEP / assembly file";
      const si = el("selectionInfo");
      if (currentContext.selectedShapeIDs && currentContext.selectedShapeIDs.length > 0) {
        si.textContent = currentContext.selectedShapeIDs.join(", ");
      } else {
        si.textContent = "No 3D shape selected (click a part or face in viewer)";
      }
    }

    function renderReview(bundle) {
      currentReview = bundle;
      const box = el("inspectBox");
      clearEl(box);
      if (!bundle) {
        box.style.display = "none";
        return;
      }
      box.style.display = "block";
      if (bundle.element && bundle.element.summary) {
        const p = bundle.element.summary;
        addLine(box, "Part", p.path, true);
        addLine(box, "BBox (mm)", p.bbox_size.map((v) => Number(v).toFixed(1)).join(" x "));
        addLine(box, "Faces", String(p.face_count));
      }
      if (bundle.installed_part && bundle.installed_part.catalog_part) {
        const cp = bundle.installed_part.catalog_part;
        const badge = cp.geometry_source === "proxy_bbox" ? " [Proxy]" : " [STEP]";
        addLine(box, "Catalog", cp.name + " (" + cp.id + ")" + badge);
        if (cp.mass_g != null) addLine(box, "Mass", cp.mass_g + " g");
        if (cp.url) addLink(box, "Marketplace: " + (cp.mpn || cp.vendor || cp.url), cp.url);
      }
      const clearances = bundle.clearances || [];
      const collisions = clearances.filter((c) => c.status === "collision" || c.status === "error");
      const tight = clearances.filter((c) => c.status === "tight");
      const pill = document.createElement("span");
      if (collisions.length > 0) {
        pill.className = "pill err";
        pill.textContent = collisions.length + " collision(s)";
      } else if (tight.length > 0) {
        pill.className = "pill warn";
        pill.textContent = tight.length + " tight clearance(s)";
      } else {
        pill.className = "pill ok";
        pill.textContent = "Clearances OK";
      }
      box.appendChild(pill);
      if (bundle.review_notes && bundle.review_notes.length > 0) {
        const notePill = document.createElement("span");
        notePill.className = "pill";
        notePill.textContent = bundle.review_notes.length + " note(s)";
        box.appendChild(notePill);
      }
    }

    function renderPreview(draft) {
      currentPreview = draft;
      const box = el("refBox");
      clearEl(box);
      if (!draft) {
        box.style.display = "none";
        return;
      }
      box.style.display = "block";
      addLine(box, "Marketplace", (draft.marketplace || "web") + (draft.sku ? " / SKU " + draft.sku : ""));
      if (draft.title) addLine(box, "Title", draft.title);
      if (draft.mpn) addLine(box, "MPN", draft.mpn);
      if (draft.price_usd != null) addLine(box, "Price", "$" + draft.price_usd);
      if (draft.extracted_bbox_mm) {
        addLine(box, "Dims (mm)", draft.extracted_bbox_mm.join(" x "));
      }
      if (draft.fetch_status && draft.fetch_status !== "ok") {
        addLine(box, "Fetch", draft.fetch_status + (draft.fetch_error ? " (" + draft.fetch_error + ")" : ""));
      }
      if (draft.url) addLink(box, "Open listing", draft.url);
    }

    function populateCatalog(parts) {
      const sel = el("catalogSelect");
      clearEl(sel);
      const first = document.createElement("option");
      first.value = "";
      first.textContent = "-- Pick curated catalog part (" + (parts || []).length + ") --";
      sel.appendChild(first);
      for (const p of parts || []) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = "[" + p.category + "] " + p.name + " (" + p.mass_g + "g)";
        sel.appendChild(opt);
      }
    }

    function collectPromptPayload() {
      const summary = currentReview && currentReview.element && currentReview.element.summary
        ? {
            bbox_size: currentReview.element.summary.bbox_size,
            face_count: currentReview.element.summary.face_count,
            installed_part_id: currentReview.installed_part?.catalog_part?.id,
            collision_count: (currentReview.clearances || []).filter((c) => c.status === "collision").length
          }
        : null;
      return {
        action: el("actionSelect").value,
        prompt: el("promptInput").value,
        componentRef: el("refInput").value,
        marketplacePreview: currentPreview,
        reviewSummary: summary
      };
    }

    el("btnRefresh").addEventListener("click", () => vscode.postMessage({ cmd: "refresh" }));
    el("btnInspect").addEventListener("click", () => {
      setStatus("Inspecting selected element...");
      vscode.postMessage({ cmd: "inspectSelected" });
    });
    el("btnBom").addEventListener("click", () => {
      setStatus("Generating Markdown BOM...");
      vscode.postMessage({ cmd: "copyBom" });
    });
    el("btnFetchRef").addEventListener("click", () => {
      const url = el("refInput").value.trim();
      if (!url) {
        setStatus("Paste a marketplace URL first.");
        return;
      }
      setStatus("Fetching marketplace metadata...");
      vscode.postMessage({ cmd: "fetchMarketplace", url });
    });
    el("catalogSelect").addEventListener("change", (e) => {
      const val = e.target.value;
      if (val) {
        el("refInput").value = val;
        currentPreview = null;
        renderPreview(null);
      }
    });
    el("btnSendChat").addEventListener("click", () => {
      vscode.postMessage({ cmd: "sendToChat", payload: collectPromptPayload() });
    });
    el("btnCopyPrompt").addEventListener("click", () => {
      vscode.postMessage({ cmd: "copyPrompt", payload: collectPromptPayload() });
    });
    el("btnPinNote").addEventListener("click", () => {
      vscode.postMessage({ cmd: "pinNote", payload: collectPromptPayload() });
    });

    window.addEventListener("message", (event) => {
      const msg = event.data || {};
      if (msg.type === "context") {
        renderContext(msg.context);
      } else if (msg.type === "catalog") {
        populateCatalog(msg.parts);
      } else if (msg.type === "review") {
        renderReview(msg.bundle);
        setStatus("Element review updated.");
      } else if (msg.type === "marketplacePreview") {
        renderPreview(msg.draft);
        setStatus("Marketplace metadata fetched.");
      } else if (msg.type === "status") {
        setStatus(msg.message);
      }
    });

    vscode.postMessage({ cmd: "ready" });
  </script>
</body>
</html>`;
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
                this.postMessage({ type: "context", context: ctx });
            })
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

    private async refreshState(): Promise<void> {
        this.postMessage({ type: "context", context: this.currentContext() });
        try {
            const parts = await this.runCadStudioJson(["catalog", "list"]);
            this.postMessage({ type: "catalog", parts });
        } catch (err: any) {
            output.debug(`aiStudio catalog list skipped: ${err?.message ?? err}`);
        }
    }

    private async handleInspectSelected(): Promise<void> {
        const ctx = this.currentContext();
        if (!ctx.activeFile) {
            this.postMessage({ type: "status", message: "Open a STEP or *.assembly.yaml file first." });
            return;
        }
        const args = ["review", ctx.activeFile];
        if (ctx.selectedShapeIDs.length > 0) {
            args.push("--part", ctx.selectedShapeIDs[0]);
        }
        try {
            const bundle = await this.runCadStudioJson(args);
            this.postMessage({ type: "review", bundle });
        } catch (err: any) {
            const msg = err?.stderr || err?.message || String(err);
            this.postMessage({ type: "status", message: `Inspect failed: ${msg}` });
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
        const target = ctx.selectedShapeIDs[0] || path.basename(ctx.activeFile);
        const args = ["note", "add", ctx.activeFile, "--target", target, "--comment", comment];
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

    private async handleDispatchPrompt(payload: any, openChat: boolean): Promise<void> {
        const packet = buildAiPromptPacket({
            action: (payload?.action as PromptAction) || "custom",
            prompt: String(payload?.prompt ?? ""),
            context: this.currentContext(),
            componentRef: String(payload?.componentRef ?? ""),
            marketplacePreview: payload?.marketplacePreview ?? null,
            reviewSummary: payload?.reviewSummary ?? null
        });
        await vscode.env.clipboard.writeText(packet);
        if (openChat) {
            try {
                await vscode.commands.executeCommand("workbench.action.chat.open", {
                    query: packet
                });
                this.postMessage({ type: "status", message: "Sent CAD prompt to AI Chat (also copied)." });
                return;
            } catch {
                // Fall back cleanly when running in an IDE chat surface without workbench.action.chat.open
            }
        }
        this.postMessage({
            type: "status",
            message: "Copied CAD prompt + 3D selection + marketplace ref to clipboard."
        });
        vscode.window.showInformationMessage(
            "Copied CAD AI prompt + 3D selection + marketplace reference to clipboard."
        );
    }

    private async handleMessage(msg: any): Promise<void> {
        switch (msg?.cmd) {
            case "ready":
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

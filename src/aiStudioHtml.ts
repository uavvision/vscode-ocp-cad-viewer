/*
   Page of the AI Review sidebar panel. Every value from the engine or a web page is set with textContent.
*/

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
    <div id="busyLine" class="status-line"></div>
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

    function renderReview(bundle, view) {
      currentReview = bundle;
      const box = el("inspectBox");
      clearEl(box);
      if (!bundle || !view) {
        box.style.display = "none";
        return;
      }
      box.style.display = "block";
      for (const r of view.rows) addLine(box, r.label, r.value, !!r.mono);
      for (const l of view.links) addLink(box, l.label, l.url);
      const pill = document.createElement("span");
      pill.className = "pill " + ({ ok: "ok", problems: "err", unknown: "warn", not_checked: "warn" }[view.check.level] || "warn");
      pill.textContent = view.check.text;
      box.appendChild(pill);
      if (view.notes > 0) {
        const notePill = document.createElement("span");
        notePill.className = "pill";
        notePill.textContent = view.notes + " note(s)";
        box.appendChild(notePill);
      }
    }

    function setBusy(on, message) {
      el("busyLine").textContent = on ? message || "Inspection running..." : "";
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
            checks_status: currentReview.checks && currentReview.checks.status ? currentReview.checks.status : "not_checked"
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
      } else if (msg.type === "busy") {
        setBusy(msg.on, msg.message);
      } else if (msg.type === "review") {
        renderReview(msg.bundle, msg.view);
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

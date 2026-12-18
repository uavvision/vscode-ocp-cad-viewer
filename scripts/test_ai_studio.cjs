#!/usr/bin/env node
"use strict";

const assert = require("assert");
const Module = require("module");
const path = require("path");

class FakeEventEmitter {
    constructor() {
        this.listeners = [];
        this.event = (fn) => {
            this.listeners.push(fn);
            return { dispose: () => {} };
        };
    }
    fire(val) {
        for (const fn of this.listeners) fn(val);
    }
}

let fakeVscode;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
        return (fakeVscode = fakeVscode || {
            EventEmitter: FakeEventEmitter,
            workspace: {
                getConfiguration: () => ({ get: (_k, def) => def }),
                workspaceFolders: []
            },
            window: { createOutputChannel: () => ({ appendLine() {}, show() {}, hide() {} }) },
            commands: {},
            env: {},
            extensions: { getExtension: () => undefined },
            // Approximation of vscode.Uri: toString encodes the query once; the receiving side decodes it once.
            Uri: {
                parse: (s) => ({ toString: () => s }),
                from: (c) => ({
                    ...c,
                    toString: () =>
                        `${c.scheme}://${c.authority}${c.path}` + (c.query ? "?" + encodeURIComponent(c.query) : "")
                })
            }
        });
    }
    return origLoad.call(this, request, parent, isMain);
};

const { claudeParsePrompt, buildClaudeLink, MAX_LINK_CHARS } = require(path.join(__dirname, "..", "out", "aiPromptLink.js"));
const { describeReview } = require(path.join(__dirname, "..", "out", "aiReviewView.js"));
const fs = require("fs");
const os = require("os");
const vscodeFake = Module._load("vscode");

const {
    AiStudioViewProvider,
    buildAiPromptPacket,
    buildAiStudioHtml,
    isAllowedExternalUrl
} = require(path.join(__dirname, "..", "out", "aiStudioPanel.js"));

// 1. isAllowedExternalUrl
assert.strictEqual(isAllowedExternalUrl("https://shop.siyi.biz/products/siyi-a8-mini"), true);
assert.strictEqual(isAllowedExternalUrl("http://localhost:8080/part.step"), true);
assert.strictEqual(isAllowedExternalUrl("javascript:alert(1)"), false);
assert.strictEqual(isAllowedExternalUrl("file:///etc/passwd"), false);
assert.strictEqual(isAllowedExternalUrl("not a url"), false);

// 2. buildAiPromptPacket with marketplace ref + 3D selection
const packet = buildAiPromptPacket({
    action: "replace",
    prompt: "Swap legacy camera for SIYI A8 Mini and check nose bay clearance.",
    context: {
        activeFile: "/tmp/uav_nose_bay.assembly.yaml",
        selectedShapeIDs: ["/UAV_Nose_Bay/Payload/Camera_Legacy_EO"],
        selectedText: "Camera_Legacy_EO",
        port: 3939
    },
    componentRef: "https://shop.siyi.biz/products/siyi-a8-mini",
    marketplacePreview: {
        marketplace: "siyi",
        title: "SIYI A8 Mini",
        price_usd: 399
    },
    reviewSummary: {
        bbox_size: [50, 48, 52],
        face_count: 14,
        collision_count: 0
    }
});

assert.ok(packet.includes("Swap legacy camera for SIYI A8 Mini"));
assert.ok(packet.includes("replace_with_marketplace_part"));
const jsonMatch = packet.match(/```json\n([\s\S]*?)\n```/);
assert.ok(jsonMatch, "packet should include a JSON context block");
const parsed = JSON.parse(jsonMatch[1]);
assert.strictEqual(parsed.action, "replace");
assert.strictEqual(parsed.componentReference, "https://shop.siyi.biz/products/siyi-a8-mini");
assert.deepStrictEqual(parsed.selectedShapeIDs, ["/UAV_Nose_Bay/Payload/Camera_Legacy_EO"]);
assert.strictEqual(parsed.marketplaceMetadata.marketplace, "siyi");

// 3. buildAiStudioHtml CSP nonce & interactive controls
const html = buildAiStudioHtml("vscode-webview://src", "AI_NONCE_42");
assert.ok(html.includes("Content-Security-Policy"));
assert.ok(html.includes("script-src 'nonce-AI_NONCE_42'"));
assert.ok(html.includes('<script nonce="AI_NONCE_42">'));
assert.ok(!html.includes("<script>"));
for (const id of [
    "btnInspect",
    "btnFetchRef",
    "refInput",
    "catalogSelect",
    "actionSelect",
    "promptInput",
    "btnSendChat",
    "btnCopyPrompt",
    "btnPinNote"
]) {
    assert.ok(html.includes(`id="${id}"`), `HTML missing control #${id}`);
}



// 4. The Claude Code link: what its handler decodes must be the prompt, byte for byte.
function roundTrip(prompt) {
    const link = buildClaudeLink(vscodeFake.Uri, "vscode", prompt);
    assert.strictEqual(link.kind, "full");
    const text = link.uri.toString();
    assert.ok(text.startsWith("vscode://anthropic.claude-code/open?prompt%3D"), text);
    const query = decodeURIComponent(text.split("?")[1]); // VS Code decodes the link once ...
    return claudeParsePrompt(query); // ... the Claude Code handler decodes %XX runs again
}
for (const p of [
    'say "hi" and \'bye\'',
    "line1\nline2\n\ttabbed",
    "a&b=c&session=evil&windowId=1",
    "frag#ment ?x=1",
    "100% sure, %41 stays %41, %zz, 50%",
    "a+b c+d",
    "no+spaces+here",
    "Привіт, замініть камеру на SIYI A8",
    "%D0%9F literal escapes",
    "mix: \"q\" & # % + Ж\nend"
]) {
    assert.strictEqual(roundTrip(p), p, JSON.stringify(p));
}
const huge = buildClaudeLink(vscodeFake.Uri, "vscode-insiders", "ж".repeat(MAX_LINK_CHARS));
assert.strictEqual(huge.kind, "empty");
assert.strictEqual(huge.uri.toString(), "vscode-insiders://anthropic.claude-code/open");

// 5. Review view: green only for checks.status == "ok"; missing fields are shown as missing.
const okBundle = {
    element: {
        summary: { path: "/A/B", bbox_size: [1, 2, 3], face_count: 6 },
        size: { own_axes_mm: [30, 20, 10], assembly_axes_mm: [10, 30, 20], volume_mm3: 6000.4, mass_g: null },
        face: { index: 3, area_mm2: 600, center: [1, 2, 3], normal: [0, 0, 1] },
        origin: { kind: "installed", path: null, instance_id: "cam1" },
        grade: "library"
    },
    installed_part: {
        catalog_part: {
            id: "cam", name: "Cam", url: "https://shop.example/cam",
            sources: [{ marketplace: "m", url: "https://m.example/x", datasheet_url: "https://vendor.example/ds.pdf" }]
        }
    },
    checks: { status: "ok", reason: "all pairs measured", pairs_checked: 4, pairs_unknown: 0 }
};
let v = describeReview(okBundle);
assert.strictEqual(v.check.level, "ok");
const row = (view, label) => view.rows.find((r) => r.label === label).value;
assert.strictEqual(row(v, "Size, own axes"), "30.0 x 20.0 x 10.0 mm");
assert.strictEqual(row(v, "Size, assembly axes"), "10.0 x 30.0 x 20.0 mm");
assert.strictEqual(row(v, "Mass"), "unknown");
assert.strictEqual(row(v, "Grade"), "library");
assert.ok(row(v, "Clicked face").includes("face 3"));
assert.ok(v.links.some((l) => l.url === "https://vendor.example/ds.pdf"));
for (const status of ["problems", "not_checked", "unknown", "OK", "", undefined, 5]) {
    v = describeReview({ ...okBundle, checks: { status, reason: "why" } });
    assert.notStrictEqual(v.check.level, "ok", String(status));
}
assert.strictEqual(describeReview({ ...okBundle, checks: { status: "unknown", reason: "no distance" } }).check.text.includes("no distance"), true);
// Old engine: only summary and an old "clearances" list, which must not turn green.
v = describeReview({ element: { summary: { path: "/A", bbox_size: [1, 2, 3], face_count: 1 } }, clearances: [] });
assert.strictEqual(v.check.level, "not_checked");
assert.ok(row(v, "Size, own axes").startsWith("unknown"));
assert.ok(row(v, "Grade").startsWith("unknown"));
assert.ok(row(v, "Mass") === "unknown" && row(v, "Volume") === "unknown");
assert.ok(row(v, "Size, assembly axes").includes("bounding box only"));
assert.strictEqual(row(v, "Purchase link"), "none recorded");
v = describeReview(null);
assert.strictEqual(v.check.level, "not_checked");

// 6. The page keeps values as text, with the CSP intact.
assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(html));
assert.ok(html.includes("default-src 'none'"));

// 7. An older answer must not replace the latest one.
async function staleTest() {
    require(path.join(__dirname, "..", "out", "output.js")).open();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aistudio-"));
    const cli = path.join(dir, "fakecli.sh");
    fs.writeFileSync(
        cli,
        '#!/bin/sh\nif [ "$3" = "--part" ] && [ "$4" = "/slow" ]; then sleep 1; fi\necho "{\\"element\\":{\\"summary\\":{\\"path\\":\\"$4\\",\\"bbox_size\\":[1,1,1],\\"face_count\\":1}}}"\n',
        { mode: 0o755 }
    );
    const ctx = { activeFile: "/tmp/x.step", selectedShapeIDs: ["/slow"], selectedText: "", port: 1 };
    const provider = new AiStudioViewProvider(() => ({ isStarted: () => true, getSelectionContext: () => ctx }), () => cli);
    const sent = [];
    provider.resolveWebviewView({
        webview: { options: {}, cspSource: "x", onDidReceiveMessage: () => {}, postMessage: (m) => sent.push(m) }
    });
    const first = provider.handleMessage({ cmd: "inspectSelected" });
    await new Promise((r) => setTimeout(r, 100));
    ctx.selectedShapeIDs = ["/fast"];
    await provider.handleMessage({ cmd: "inspectSelected" });
    await first;
    const reviews = sent.filter((m) => m.type === "review");
    assert.strictEqual(reviews.length, 1, JSON.stringify(sent));
    assert.strictEqual(reviews[0].bundle.element.summary.path, "/fast");
    assert.ok(sent.some((m) => m.type === "busy" && m.on === true));
    assert.strictEqual(sent[sent.length - 1].type === "busy" || sent[sent.length - 1].type === "review", true);
    fs.rmSync(dir, { recursive: true, force: true });
}

// 8. Send to AI chat: clipboard always, honest wording, missing extension, long prompt.
async function sendTest() {
    const env = vscodeFake.env;
    let clip = "";
    const opened = [];
    env.clipboard = { writeText: async (t) => (clip = t) };
    env.uriScheme = "vscode-insiders";
    env.openExternal = async (u) => (opened.push(u.toString()), true);
    vscodeFake.window.showInformationMessage = () => {};
    const ctx = { activeFile: "/tmp/x.step", selectedShapeIDs: ["/a"], selectedText: "", port: 1 };
    const provider = new AiStudioViewProvider(() => ({ isStarted: () => true, getSelectionContext: () => ctx }), () => "x");
    const sent = [];
    provider.resolveWebviewView({
        webview: { options: {}, cspSource: "x", onDidReceiveMessage: () => {}, postMessage: (m) => sent.push(m) }
    });
    const last = () => sent[sent.length - 1].message;
    vscodeFake.extensions.getExtension = () => undefined;
    await provider.handleMessage({ cmd: "sendToChat", payload: { action: "custom", prompt: "hi" } });
    assert.ok(clip.includes("hi") && opened.length === 0 && last().includes("not installed"), last());
    vscodeFake.extensions.getExtension = () => ({});
    await provider.handleMessage({ cmd: "sendToChat", payload: { action: "custom", prompt: "Привіт" } });
    assert.ok(opened[0].startsWith("vscode-insiders://anthropic.claude-code/open?prompt"), opened[0]);
    assert.ok(/Asked Claude Code/.test(last()) && !/\b(sent|delivered)\b/i.test(last()), last());
    await provider.handleMessage({ cmd: "sendToChat", payload: { action: "custom", prompt: "ж".repeat(MAX_LINK_CHARS) } });
    assert.strictEqual(opened[1], "vscode-insiders://anthropic.claude-code/open");
    assert.ok(last().includes("Paste") && clip.includes("ж".repeat(100)), last());
}

staleTest().then(sendTest).then(
    () => console.log("aiStudioPanel unit tests passed"),
    (e) => {
        console.error(e);
        process.exit(1);
    }
);

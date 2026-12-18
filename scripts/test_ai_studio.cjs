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

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
        return {
            EventEmitter: FakeEventEmitter,
            workspace: {
                getConfiguration: () => ({ get: (_k, def) => def }),
                workspaceFolders: []
            },
            window: {},
            commands: {},
            env: {},
            Uri: { parse: (s) => ({ toString: () => s }) }
        };
    }
    return origLoad.call(this, request, parent, isMain);
};

const {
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

console.log("aiStudioPanel unit tests passed");

#!/usr/bin/env node
"use strict";

const assert = require("assert");
const Module = require("module");
const path = require("path");

class FakeEventEmitter {
    constructor() {
        this.event = () => ({ dispose: () => {} });
    }
    fire() {}
}

// Minimal vscode stub so pure helpers in out/stepOpener.js can be unit-tested without Electron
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
            env: {}
        };
    }
    return origLoad.call(this, request, parent, isMain);
};

const {
    resolveCadStudioCli,
    formatSelectionContext,
    escapeHtml,
    buildStepPreviewHtml
} = require(path.join(__dirname, "..", "out", "stepOpener.js"));

// 1. resolveCadStudioCli
assert.strictEqual(
    resolveCadStudioCli("/custom/bin/cad-studio", [], (p) => p === "/custom/bin/cad-studio"),
    "/custom/bin/cad-studio"
);
assert.throws(
    () => resolveCadStudioCli("/does/not/exist/cad-studio", [], () => false),
    /does not exist/
);
assert.strictEqual(
    resolveCadStudioCli("", ["/ws/proj"], (p) => p === "/ws/proj/.venv/bin/cad-studio"),
    "/ws/proj/.venv/bin/cad-studio"
);
assert.strictEqual(
    resolveCadStudioCli("", ["/ws/proj"], (p) => p === "/ws/cad-studio/.venv/bin/cad-studio"),
    "/ws/cad-studio/.venv/bin/cad-studio"
);
assert.strictEqual(
    resolveCadStudioCli("", ["/ws/proj"], () => false),
    "cad-studio"
);

// 2. formatSelectionContext
const formatted = formatSelectionContext({
    activeFile: "/tmp/bay.step",
    selectedShapeIDs: ["/Bay/Cam"],
    selectedText: "Cam",
    port: 3939
});
assert.ok(formatted.startsWith("```json\n") && formatted.endsWith("\n```"));
const parsed = JSON.parse(formatted.replace(/^```json\n|\n```$/g, ""));
assert.deepStrictEqual(parsed.selectedShapeIDs, ["/Bay/Cam"]);

// 3. escapeHtml & buildStepPreviewHtml CSP + nonce
assert.strictEqual(escapeHtml(`<img "x" 'y' &>`), "&lt;img &quot;x&quot; &#39;y&#39; &amp;&gt;");
const html = buildStepPreviewHtml('/tmp/a<script>"b.step', "vscode-webview://src", "NONCE123");
assert.ok(html.includes("Content-Security-Policy"));
assert.ok(html.includes("script-src 'nonce-NONCE123'"));
assert.ok(html.includes('<script nonce="NONCE123">'));
assert.ok(!html.includes("<script>"));
assert.ok(html.includes("&lt;script&gt;&quot;b.step"));

console.log("stepOpener unit tests passed");

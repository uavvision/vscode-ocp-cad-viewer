#!/usr/bin/env node
"use strict";
// The agreement with cad-studio (the engine), tested against this side's real code.
//
// scripts/viewer_contract.json is the one statement of what crosses between the engine and the panel; the engine
// keeps the same bytes in tests/contract/viewer_contract.json and runs them against its own code. Here the file is
// tied to the real command server (a real WebSocket), the real controller, the real panel calling a recording CLI,
// the real review view and the real prompt text. Rename a field in this side's code and the matching check fails;
// rename it in the file only, and the engine's gate fails.
//
// Not covered: how Python's ocp_vscode unwraps the status message (the engine's test starts from the unwrapped text).

const assert = require("assert");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { WebSocket } = require("ws");
const { getFake } = require("./fake_vscode.cjs");

const out = path.join(__dirname, "..", "out");
const { AiStudioViewProvider, buildAiPromptPacket } = require(path.join(out, "aiStudioPanel.js"));
const { OCPCADController } = require(path.join(out, "controller.js"));
const { describeReview } = require(path.join(out, "aiReviewView.js"));
require(path.join(out, "output.js")).open();
const vscodeFake = getFake();
vscodeFake.window.showErrorMessage = () => {};
vscodeFake.window.showInformationMessage = () => {};
vscodeFake.env.clipboard = { writeText: async () => {} };

const CONTRACT_FILE = path.join(__dirname, "viewer_contract.json");
const CONTRACT = JSON.parse(fs.readFileSync(CONTRACT_FILE, "utf8"));

/** The engine's copy of the contract, or undefined when there is no fitting checkout. A worktree
 *  `<repo>-worktrees/<item>` is compared only with the engine's worktree of the SAME item, never with its main
 *  checkout (main is older than the item until both are merged); a main checkout with the engine's main checkout. */
function peerContractFile(root = path.join(__dirname, "..")) {
    const engine = "cad-studio";
    const parent = path.dirname(root);
    const peer = path.basename(parent).endsWith("-worktrees")
        ? path.join(path.dirname(parent), `${engine}-worktrees`, path.basename(root))
        : path.join(parent, engine);
    const file = path.join(peer, "tests", "contract", "viewer_contract.json");
    return fs.existsSync(file) ? file : undefined;
}

function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer().listen(0, "127.0.0.1", () => {
            const { port } = s.address();
            s.close(() => resolve(port));
        });
    });
}

/** Sends `C:<json>` as Python does and returns the next reply. */
function ask(ws, payload) {
    return new Promise((resolve) => {
        ws.once("message", (m) => resolve(JSON.parse(m.toString())));
        ws.send("C:" + JSON.stringify(payload));
    });
}

async function commandServer() {
    const c = new OCPCADController({}, await freePort(), {}, {});
    assert.strictEqual(await c.startCommandServer(), true);
    const ws = new WebSocket(`ws://127.0.0.1:${c.port}`);
    await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
    return { c, ws, close: () => (ws.close(), c.wss.close(), c.server.close()) };
}

async function checkWire() {
    const { set_active_file: sa, status } = CONTRACT;
    const { c, ws, close } = await commandServer();
    try {
        assert.deepStrictEqual(await ask(ws, sa.command), sa.reply_ok);
        const reply = await ask(ws, "status");
        assert.strictEqual(reply.command, status.command);
        for (const [key, value] of Object.entries(status.text)) {
            assert.deepStrictEqual(reply.text[key], value, `status.text.${key}`);
        }
        const ctx = c.getSelectionContext();
        assert.deepStrictEqual(ctx.cadStudioModel, status.text.cadStudioModel);
        assert.strictEqual(ctx.activeFile, status.text.activeFile);

        // A model above the size limit never arrived: the command is refused with the contract's reply.
        c.onConnectionError(Object.assign(new Error("too large"), { code: "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" }));
        assert.deepStrictEqual(await ask(ws, sa.command), sa.reply_refused);
    } finally {
        close();
    }
}

/** A recording stand-in for the cad-studio CLI: appends its arguments to a log, answers as the contract says. */
function recordingCli(dir) {
    const log = path.join(dir, "calls.jsonl");
    const answers = {
        catalog: [],
        review: CONTRACT.review_bundle,
        note: CONTRACT.cli_replies.note_add,
        marketplace: {},
        bom: "| BOM |"
    };
    const cli = path.join(dir, "cli.cjs");
    fs.writeFileSync(
        cli,
        `#!${process.execPath}
const args = process.argv.slice(2);
require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const a = ${JSON.stringify(answers)};
const r = a[args[0]];
process.stdout.write(typeof r === "string" ? r : JSON.stringify(r));
`,
        { mode: 0o755 }
    );
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
    return { cli, calls, reset: () => fs.rmSync(log, { force: true }) };
}

async function checkCliCalls() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-"));
    try {
        const { cli, calls, reset } = recordingCli(dir);
        const { panel, cli_calls: expected } = CONTRACT;
        const ctx = { ...panel.context, selectedText: "", port: 1 };
        const provider = new AiStudioViewProvider(
            () => ({ isStarted: () => true, getSelectionContext: () => ({ ...ctx, selectedShapeIDs: [...ctx.selectedShapeIDs] }) }),
            () => cli
        );
        provider.resolveWebviewView({
            webview: { options: {}, cspSource: "csp", onDidReceiveMessage: () => {}, postMessage: () => {} }
        });
        const run = async (message) => (reset(), await provider.handleMessage(message), calls());

        assert.deepStrictEqual(await run({ cmd: "refresh" }), [expected.catalog_list]);
        assert.deepStrictEqual(await run({ cmd: "fetchMarketplace", url: panel.fetch_url }), [expected.marketplace_fetch]);
        assert.deepStrictEqual(await run({ cmd: "copyBom" }), [expected.bom_markdown]);
        assert.deepStrictEqual(await run({ cmd: "inspectSelected" }), [expected.review_part]);
        // The note, then the review that follows it.
        const pinned = await run({ cmd: "pinNote", payload: { prompt: panel.note_comment, componentRef: panel.note_ref_url } });
        assert.deepStrictEqual(pinned, [expected.note_add, expected.review_part]);
        ctx.selectedShapeIDs = [];
        assert.deepStrictEqual(await run({ cmd: "inspectSelected" }), [expected.review_file]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function checkBundle() {
    const view = describeReview(CONTRACT.review_bundle);
    const text = view.rows.map((r) => `${r.label}: ${r.value}`).join("\n");
    assert.ok(!/not reported by the engine|unknown/.test(text), "the contract's bundle is fully read:\n" + text);
    assert.deepStrictEqual(view.check.level, "ok", view.check.text);
    const { element, installed_part: installed } = CONTRACT.review_bundle;
    for (const want of [element.summary.path, element.origin.instance_id, element.grade, `face ${element.face.index}`, installed.catalog_part.id]) {
        assert.ok(text.includes(want), `${want} in:\n${text}`);
    }
    const urls = view.links.map((l) => l.url);
    for (const want of [installed.catalog_part.url, installed.catalog_part.sources[0].datasheet_url, installed.catalog_part.sources[0].cad_url]) {
        assert.ok(urls.includes(want), `${want} is a link`);
    }
}

function checkToolNames() {
    const actions = ["review", "replace", "place", "compare", "custom"];
    const named = new Set();
    const context = { ...CONTRACT.panel.context, selectedText: "", port: 1 };
    for (const action of actions) {
        const packet = buildAiPromptPacket({ action, prompt: "x", context });
        for (const m of packet.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
            named.add(m[1]);
        }
    }
    const argumentNames = Object.values(CONTRACT.mcp_arguments_in_prompts).flat();
    const tools = [...named].filter((n) => !argumentNames.includes(n));
    assert.deepStrictEqual(tools.sort(), [...CONTRACT.mcp_tools_in_prompts].sort());
    // The prompt tells the agent to pass the argument to the tool the contract names for it.
    assert.ok(argumentNames.every((a) => named.has(a)), "every argument of the contract is named in a prompt");
}

function checkCopies() {
    const peer = peerContractFile();
    if (!peer) {
        console.log("contract: no checkout of the engine for this tree, copies not compared");
        return;
    }
    assert.ok(fs.readFileSync(peer).equals(fs.readFileSync(CONTRACT_FILE)), `${peer} and ${CONTRACT_FILE} differ: change both together`);
}

async function main() {
    checkCopies();
    checkBundle();
    checkToolNames();
    await checkWire();
    await checkCliCalls();
    console.log("contract tests passed");
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

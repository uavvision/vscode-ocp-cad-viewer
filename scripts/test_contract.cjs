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
const { describeReview, summarizeReview } = require(path.join(out, "aiReviewView.js"));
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

/** Sends `C:<json>` as Python does and returns the next reply; no reply in 3 s is a failure, not a hang. */
function ask(ws, payload) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ws.removeListener("message", onMessage);
            reject(new Error(`no reply to ${JSON.stringify(payload)}`));
        }, 3000);
        const onMessage = (m) => (clearTimeout(timer), resolve(JSON.parse(m.toString())));
        ws.once("message", onMessage);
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
        // A model on screen, then cad-studio says which file it is, then the user clicks a face on the page.
        const model = JSON.stringify({ type: "data", data: { shapes: { parts: [{}] } }, config: {} });
        c.onPageStarted();
        c.onStatusMessage({ command: "status", text: { model_seq: 0 } });
        c.onModelMessage(model);
        assert.deepStrictEqual(await ask(ws, sa.command), sa.reply_ok);
        c.onStatusMessage({
            command: "status",
            text: { selected: { "/Bay/Screw(0)/faces": [1] }, selectedText: "1", selection_seq: 1, model_seq: 1 }
        });
        // A later camera message: the reply must give the selection from the controller, not the page's old message.
        c.onStatusMessage({ command: "status", text: { zoom: 2, selection_seq: 1, model_seq: 1 } });
        const reply = await ask(ws, "status");
        assert.strictEqual(reply.command, status.command);
        // The engine reads these four; each must be in the contract, and the contract's value must be what is replied.
        assert.deepStrictEqual(Object.keys(status.text).sort(), ["activeFile", "cadStudioModel", "selectedShapeIDs", "selectedText"]);
        assert.deepStrictEqual(status.text.selectedShapeIDs, ["/Bay/Screw(0)/faces/faces_1"]);
        assert.strictEqual(status.text.selectedText, "1");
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
        const posted = [];
        const provider = new AiStudioViewProvider(
            () => ({ isStarted: () => true, getSelectionContext: () => ({ ...ctx, selectedShapeIDs: [...ctx.selectedShapeIDs] }) }),
            () => cli
        );
        provider.resolveWebviewView({
            webview: { options: {}, cspSource: "csp", onDidReceiveMessage: () => {}, postMessage: (m) => posted.push(m) }
        });
        const run = async (message) => (reset(), await provider.handleMessage(message), calls());

        assert.deepStrictEqual(await run({ cmd: "refresh" }), [expected.catalog_list]);
        assert.deepStrictEqual(await run({ cmd: "fetchMarketplace", url: panel.fetch_url }), [expected.marketplace_fetch]);
        assert.deepStrictEqual(await run({ cmd: "copyBom" }), [expected.bom_markdown]);
        assert.deepStrictEqual(await run({ cmd: "inspectSelected" }), [expected.review_part]);
        // The note, then the review that follows it.
        const pinned = await run({ cmd: "pinNote", payload: { prompt: panel.note_comment, componentRef: panel.note_ref_url } });
        assert.deepStrictEqual(pinned, [expected.note_add, expected.review_part]);
        // The id in the engine's reply is what the user is told.
        assert.ok(
            posted.some((m) => m.type === "status" && m.message === "Pinned note-001 on /Bay/Screw(0)."),
            JSON.stringify(posted.filter((m) => m.type === "status"))
        );
        ctx.selectedShapeIDs = [];
        assert.deepStrictEqual(await run({ cmd: "inspectSelected" }), [expected.review_file]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const EXPECTED_VIEW = {
    rows: [
        { label: "Part", value: "/Bay/Screw", mono: true },
        { label: "Size, own axes", value: "8.0 x 3.0 x 3.0 mm" },
        { label: "Size, assembly axes", value: "3.0 x 3.0 x 8.0 mm" },
        { label: "Volume", value: "57 mm3" },
        { label: "Mass", value: "0.4 g" },
        { label: "Grade", value: "library" },
        { label: "Origin", value: "installed screw_1" },
        { label: "Clicked face", value: "face 1; area 9.0 mm2; center 0.0 x 0.0 x 8.0; normal 0, 0, 1" },
        { label: "Faces", value: "6" },
        { label: "Catalog", value: "M3 screw (screw-m3)" }
    ],
    links: [
        { label: "Product or shop page (Shop)", url: "https://shop.example/screw" },
        { label: "Product or shop page (shop)", url: "https://shop.example/p/screw-m3" },
        { label: "Datasheet", url: "https://shop.example/screw.pdf" },
        { label: "CAD file", url: "https://shop.example/screw.step" }
    ],
    check: { level: "ok", text: "Checks OK: measured (4 pairs checked, 0 unknown)" },
    notes: 0
};

// What the panel shows and says for the contract's bundle, whole and exact: a field the panel reads under another name
// (or one the contract lost) changes a row, a link, the check line or the count.
function checkBundle() {
    const bundle = CONTRACT.review_bundle;
    assert.deepStrictEqual(Object.keys(bundle.element.origin).sort(), ["instance_id", "kind", "path"]);
    assert.ok(Array.isArray(bundle.review_notes), "the contract's bundle has its (empty) list of notes");
    assert.deepStrictEqual(describeReview(bundle), EXPECTED_VIEW);
    assert.deepStrictEqual(summarizeReview(bundle), {
        part_path: "/Bay/Screw",
        bbox_size: [3, 3, 8],
        face_count: 6,
        installed_part_id: "screw-m3",
        checks_status: "ok"
    });
    // A part with no vendor is named by its mpn; a base part shows its path, an installed one its instance.
    const noVendor = JSON.parse(JSON.stringify(bundle));
    delete noVendor.installed_part.catalog_part.vendor;
    assert.strictEqual(describeReview(noVendor).links[0].label, "Product or shop page (M3-8)");
    const base = JSON.parse(JSON.stringify(bundle));
    base.element.origin = { kind: "base", path: bundle.element.summary.path, instance_id: null };
    assert.strictEqual(describeReview(base).rows.find((r) => r.label === "Origin").value, "base /Bay/Screw");
    const withNote = JSON.parse(JSON.stringify(bundle));
    withNote.review_notes = [{}];
    assert.strictEqual(describeReview(withNote).notes, 1);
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

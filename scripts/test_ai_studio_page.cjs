#!/usr/bin/env node
"use strict";
// Runs the real page script in a tiny fake DOM, wired to the real provider and a fake cad-studio CLI.
// Checks what the user would see: stale reviews, green only for "ok", prompts for the right selection.

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { getFake } = require("./fake_vscode.cjs");

const out = path.join(__dirname, "..", "out");
const { AiStudioViewProvider, buildAiStudioHtml } = require(path.join(out, "aiStudioPanel.js"));
const { OCPCADController } = require(path.join(out, "controller.js"));
require(path.join(out, "output.js")).open();
const vscodeFake = getFake();

class Node_ {
    constructor(tag) {
        this.tag = tag;
        this.children = [];
        this.listeners = {};
        this.value = "";
        this.className = "";
        this._text = "";
        const set = new Set();
        this.hiddenSet = set;
        this.classList = {
            add: (c) => set.add(c),
            remove: (c) => set.delete(c),
            contains: (c) => set.has(c) || this.className.split(/\s+/).includes(c)
        };
    }
    get firstChild() {
        return this.children[0];
    }
    removeChild(c) {
        this.children = this.children.filter((x) => x !== c);
    }
    appendChild(c) {
        this.children.push(c);
        return c;
    }
    addEventListener(e, f) {
        this.listeners[e] = f;
    }
    set textContent(v) {
        this._text = String(v);
        this.children = [];
    }
    get textContent() {
        return this._text + this.children.map((c) => c.textContent).join("");
    }
}

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aipage-"));
    const cli = path.join(dir, "cli.sh");
    // review <file> --part <id>: prints dir/<id without slash>.json after an optional delay; fails if there is none
    fs.writeFileSync(
        cli,
        `#!/bin/sh
if [ "$1" = "catalog" ]; then echo "[]"; exit 0; fi
echo "$*" > "${dir}/last_args"
f="${dir}/\${4#/}.json"
[ -f "${dir}/\${4#/}.delay" ] && sleep "$(cat "${dir}/\${4#/}.delay")"
[ -f "$f" ] || { echo "no such part" >&2; exit 1; }
cat "$f"
`,
        { mode: 0o755 }
    );
    const put = (id, bundle) => fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(bundle));
    const bundle = (name, checks, extra = {}) => ({
        element: {
            summary: { path: "/" + name, bbox_size: [1, 2, 3], face_count: 6 },
            size: { own_axes_mm: [30, 20, 10], assembly_axes_mm: [10, 30, 20], volume_mm3: 6000, mass_g: null },
            origin: { kind: "base", path: "/" + name, instance_id: null },
            grade: "library",
            ...extra
        },
        checks
    });
    put("A", bundle("A", { status: "ok", reason: "measured", pairs_checked: 4, pairs_unknown: 0 }));
    put("B", bundle("B", { status: "not_checked", reason: "plain STEP" }));
    for (const [id, checks] of Object.entries({
        sUnknown: { status: "unknown", reason: "r" },
        sNot: { status: "not_checked", reason: "r" },
        sProblems: { status: "problems", reason: "r" },
        sOkUnknownPairs: { status: "ok", pairs_unknown: 2 },
        sWeird: { status: "failed", reason: "kernel" },
        sNone: undefined
    })) {
        put(id, bundle(id, checks));
    }

    // The page, in the fake DOM, talking to the provider.
    const html = buildAiStudioHtml("csp", "n");
    assert.ok(!/ style=/.test(html), "inline style attributes are blocked by the CSP");
    const js = html.match(/<script nonce="n">([\s\S]*)<\/script>/)[1];
    let els = {};
    const get = (id) => (els[id] ??= new Node_(id));
    let onMessage;
    let provider;
    const pending = [];
    const sent = [];
    const mainFile = path.join(dir, "s.step");
    const otherFile = path.join(dir, "other.step");
    fs.writeFileSync(mainFile, "step");
    fs.writeFileSync(otherFile, "step");
    const ctx = { activeFile: mainFile, selectedShapeIDs: ["/A"], selectedText: "", port: 1 };
    provider = new AiStudioViewProvider(
        () => ({ isStarted: () => true, getSelectionContext: () => ({ ...ctx }) }),
        () => cli
    );
    // A mounted page; mounting again is what VS Code does when it rebuilds the panel.
    const mount = () => {
        els = {};
        provider.resolveWebviewView({
            webview: {
                options: {},
                cspSource: "csp",
                onDidReceiveMessage: () => {},
                postMessage: (m) => {
                    sent.push(m);
                    onMessage({ data: m });
                }
            }
        });
        new Function("document", "window", "acquireVsCodeApi", js)(
            { getElementById: get, createElement: (t) => new Node_(t) },
            { addEventListener: (e, f) => (onMessage = f) },
            () => ({ postMessage: (m) => pending.push(provider.handleMessage(m)) })
        );
        get("actionSelect").value = "custom";
    };
    mount();
    const settle = async () => {
        while (pending.length) await pending.shift();
    };
    const setCtx = (ids, file = mainFile) => {
        ctx.activeFile = file;
        ctx.selectedShapeIDs = ids;
        OCPCADController.contextEmitter.fire({ ...ctx });
    };
    const box = () => get("inspectBox");
    const visible = () => !box().classList.contains("hidden");
    const pills = () => box().children.filter((c) => /pill/.test(c.className)).map((c) => c.className);
    const text = () => box().textContent;
    const click = async (id) => {
        get(id).listeners.click();
        await settle();
    };
    let clip = "";
    vscodeFake.env.clipboard = { writeText: async (t) => (clip = t) };
    vscodeFake.env.openExternal = async () => true;
    vscodeFake.window.showInformationMessage = () => {};
    vscodeFake.extensions.getExtension = () => ({});
    await settle();

    // 1. Inspect A: rows drawn, green only here.
    await click("btnInspect");
    assert.ok(visible());
    assert.deepStrictEqual(pills(), ["pill ok"], text());
    for (const want of ["Part:", "Size, own axes:", "30.0 x 20.0 x 10.0 mm", "Volume: 6000 mm3", "Mass: unknown", "Grade: library", "Origin: base"]) {
        assert.ok(text().includes(want), want + " in " + text());
    }

    // 2. A prompt for A may carry A's summary; after selecting B it may not.
    await click("btnSendChat");
    assert.ok(clip.includes('"part_path": "/A"') && clip.includes('"checks_status": "ok"'), clip);
    setCtx(["/B"]);
    assert.ok(!visible(), "review of A must go when B is selected");
    assert.deepStrictEqual(pills(), []);
    await click("btnSendChat");
    assert.ok(!clip.includes("elementSummary") && !clip.includes('"ok"') && !clip.includes("/A\""), clip);
    assert.ok(clip.startsWith("CAD request"), clip);

    // 2b. Even if no context event arrived, a review of another selection never goes into the prompt.
    setCtx(["/A"]);
    await click("btnInspect");
    ctx.selectedShapeIDs = ["/B"];
    await click("btnSendChat");
    assert.ok(!clip.includes("part_path") && !clip.includes("checks_status"), clip);
    setCtx(["/B"]);

    // 3. Other file clears too; refresh with the same context keeps a review.
    await click("btnInspect"); // B
    assert.ok(visible() && pills()[0] === "pill warn", pills().join());
    await click("btnRefresh");
    assert.ok(visible(), "refresh in the same context keeps the review");
    setCtx(["/B"], otherFile);
    assert.ok(!visible());

    // 4. A failed inspection leaves nothing green on screen.
    setCtx(["/A"]);
    await click("btnInspect");
    assert.deepStrictEqual(pills(), ["pill ok"]);
    setCtx(["/missing"]);
    await click("btnInspect");
    assert.ok(!visible() && pills().length === 0);
    assert.ok(get("statusLine").textContent.startsWith("Inspect failed"), get("statusLine").textContent);
    assert.strictEqual(get("busyLine").textContent, "");
    await click("btnSendChat");
    assert.ok(!clip.includes("checks_status"), "a failed inspection leaves no summary: " + clip);

    // 4b. A new inspection of the same part clears the old review while it runs.
    setCtx(["/A"]);
    await click("btnInspect");
    assert.ok(visible());
    fs.writeFileSync(path.join(dir, "A.delay"), "0.4");
    get("btnInspect").listeners.click();
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!visible() && pills().length === 0, "old review must not stay while inspecting");
    await settle();
    assert.ok(visible());
    fs.unlinkSync(path.join(dir, "A.delay"));
    setCtx(["/missing"]);

    // 5. A slow answer for A, selection moved to B without a click: dropped, busy line cleared.
    fs.writeFileSync(path.join(dir, "A.delay"), "0.6");
    setCtx(["/A"]);
    get("btnInspect").listeners.click();
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(get("busyLine").textContent.includes("Inspecting"));
    setCtx(["/B"]);
    await settle();
    assert.ok(!visible() && pills().length === 0, "late answer for A must not show for B");
    assert.ok(get("statusLine").textContent.includes("inspect again"), get("statusLine").textContent);
    assert.strictEqual(get("busyLine").textContent, "");
    fs.unlinkSync(path.join(dir, "A.delay"));

    // 6. The colour of the check pill, for every state.
    const want = { sUnknown: "pill warn", sNot: "pill warn", sProblems: "pill err", sOkUnknownPairs: "pill warn", sWeird: "pill warn", sNone: "pill warn", A: "pill ok" };
    for (const [id, cls] of Object.entries(want)) {
        setCtx(["/" + id]);
        await click("btnInspect");
        assert.deepStrictEqual(pills(), [cls], id + ": " + text());
    }
    setCtx(["/sWeird"]);
    await click("btnInspect");
    assert.ok(text().includes("failed") && text().includes("kernel"), text());

    // 7. A link that is not http(s) is not clickable.
    onMessage({
        data: {
            type: "review",
            bundle: { x: 1 },
            view: { rows: [], links: [{ label: "Bad", url: "javascript:alert(1)" }, { label: "Good", url: "https://x.example/a" }], check: { level: "not_checked", text: "t" }, notes: 0 }
        }
    });
    const [bad, good] = box().children.filter((c) => c.tag === "div").map((d) => d.children[0]);
    assert.ok(!bad.listeners.click && !/ext-link/.test(bad.className));
    assert.ok(good.listeners.click && /ext-link/.test(good.className));


    // 8. The file changed on disk (not through a context event): review and prompt summary go.
    setCtx(["/A"]);
    await click("btnInspect");
    assert.deepStrictEqual(pills(), ["pill ok"]);
    fs.writeFileSync(mainFile, "step, edited by Claude");
    await click("btnSendChat");
    assert.ok(!clip.includes("checks_status"), "an edited file must not keep its review in the prompt: " + clip);
    assert.ok(!visible(), "stale review is removed from the page when found out");

    // 9. A rebuilt panel gets the review again; an edited file does not.
    await click("btnInspect");
    mount();
    await settle();
    assert.deepStrictEqual(pills(), ["pill ok"], "ready sends the review again");
    await click("btnSendChat");
    assert.ok(clip.includes('"checks_status": "ok"'), clip);
    fs.writeFileSync(mainFile, "edited again, longer");
    mount();
    await settle();
    assert.ok(!visible(), "ready must not resend a review of an edited file");

    // 10. A new model clears the review and drops a running inspection.
    await click("btnInspect");
    assert.ok(visible());
    OCPCADController.modelEmitter.fire();
    assert.ok(!visible() && get("statusLine").textContent.includes("new model"), get("statusLine").textContent);
    fs.writeFileSync(path.join(dir, "A.delay"), "0.4");
    get("btnInspect").listeners.click();
    await new Promise((r) => setTimeout(r, 100));
    OCPCADController.modelEmitter.fire();
    await settle();
    assert.ok(!visible() && pills().length === 0, "answer of an inspection started before the new model is dropped");
    assert.strictEqual(get("busyLine").textContent, "");

    // 11. The file is edited while an inspection runs: dropped with a line saying why.
    get("btnInspect").listeners.click();
    await new Promise((r) => setTimeout(r, 100));
    fs.writeFileSync(mainFile, "edited while running!!");
    await settle();
    assert.ok(!visible() && pills().length === 0);
    assert.ok(get("statusLine").textContent.includes("inspect again"), get("statusLine").textContent);
    assert.strictEqual(get("busyLine").textContent, "");

    // 12. A file that cannot be read counts as changed.
    await click("btnInspect");
    assert.ok(visible());
    fs.unlinkSync(mainFile);
    await click("btnSendChat");
    assert.ok(!clip.includes("checks_status"), clip);
    fs.writeFileSync(mainFile, "back");
    await click("btnInspect");
    assert.ok(visible());
    fs.unlinkSync(mainFile);
    get("btnInspect").listeners.click();
    await settle();
    assert.ok(!visible() && get("statusLine").textContent.includes("inspect again"), get("statusLine").textContent);
    fs.unlinkSync(path.join(dir, "A.delay"));

    // 13. An edit that keeps the size is seen by its time.
    fs.writeFileSync(mainFile, "AAAA");
    await click("btnInspect");
    assert.ok(visible());
    fs.writeFileSync(mainFile, "BBBB");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(mainFile, later, later);
    await click("btnSendChat");
    assert.ok(!clip.includes("checks_status"), clip);

    // 13b. An edit that keeps the time but changes the size is seen by its size.
    const whole = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
    fs.writeFileSync(mainFile, "AAAA");
    fs.utimesSync(mainFile, whole, whole);
    await click("btnInspect");
    fs.writeFileSync(mainFile, "AAAA plus more");
    fs.utimesSync(mainFile, whole, whole);
    await click("btnSendChat");
    assert.ok(!clip.includes("checks_status"), clip);

    // 14. The controller tells the panel when a new model arrives (source check: the socket is not run here).
    const src = fs.readFileSync(path.join(out, "controller.js"), "utf8");
    assert.ok(/Received a new model[\s\S]{0,600}this\.onModelMessage\(\)/.test(src));
    assert.ok(/set_active_file"[\s\S]{0,100}this\.onSetActiveFile\(cmd\)/.test(src));

    // 15. The engine is told the numbering and the state of the model on screen, if cad-studio pushed it.
    const lastArgs = () => fs.readFileSync(path.join(dir, "last_args"), "utf8").trim();
    await click("btnInspect");
    assert.ok(lastArgs().endsWith("--part /A"), "nothing is claimed about a model of unknown origin: " + lastArgs());
    ctx.cadStudioModel = { path: mainFile, pythonEnumeration: true, state: "s1" };
    await click("btnInspect");
    assert.ok(lastArgs().endsWith("--part /A --python-enumeration on --view-state s1"), lastArgs());
    ctx.cadStudioModel = { path: mainFile, pythonEnumeration: false, state: "s2" };
    await click("btnSendChat");
    assert.ok(!clip.includes("checks_status"), "a review of another state must not go into the prompt: " + clip);
    await click("btnInspect");
    assert.ok(lastArgs().endsWith("--python-enumeration off --view-state s2"), lastArgs());
    ctx.cadStudioModel = { path: otherFile, pythonEnumeration: false, state: "s2" };
    await click("btnInspect");
    assert.ok(lastArgs().endsWith("--part /A"), "a state of another file is not used: " + lastArgs());
    ctx.cadStudioModel = { path: mainFile, pythonEnumeration: true, state: "s3" };
    setCtx([]);
    await click("btnInspect");
    assert.ok(!lastArgs().includes("--p"), "a whole-file review has no part and no numbering: " + lastArgs());

    // 16. The controller: a new model forgets file, state and selection; set_active_file sets them.
    const status = [];
    const c = new OCPCADController({}, 3939, {}, {});
    const sub = OCPCADController.onDidChangeContext((x) => status.push(x));
    c.viewer_message = { command: "status", text: { selectedShapeIDs: ["/X"], selectedText: "x", zoom: 2 } };
    c.onSetActiveFile({ path: "/r.yaml", python_enumeration: false, state: "abc" });
    const model = { path: "/r.yaml", pythonEnumeration: false, state: "abc" };
    assert.deepStrictEqual(c.statusReply().text.cadStudioModel, model);
    assert.deepStrictEqual(c.getSelectionContext().cadStudioModel, model);
    assert.strictEqual(c.statusReply().text.activeFile, "/r.yaml");
    const events = status.length;
    c.onSetActiveFile({ path: "/r.yaml", python_enumeration: false, state: "abd" });
    assert.strictEqual(status.length, events + 1, "another state of the same file is a change");
    c.onModelMessage();
    const after = c.statusReply();
    assert.ok(!("cadStudioModel" in after.text) && !("activeFile" in after.text), JSON.stringify(after));
    assert.deepStrictEqual(after.text.selectedShapeIDs, [], "IDs of the model before are not a selection in this one");
    assert.strictEqual(after.text.zoom, 2);
    for (const bad of [{ path: "/r.yaml" }, { path: "/r.yaml", python_enumeration: "on", state: "s" }, { path: "", python_enumeration: true, state: "s" }, { path: "/r.yaml", python_enumeration: true, state: "" }]) {
        c.onSetActiveFile(bad);
        assert.ok(!("cadStudioModel" in c.statusReply().text), JSON.stringify(bad));
    }
    sub.dispose();

    fs.rmSync(dir, { recursive: true, force: true });
    console.log("aiStudio page tests passed");
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

/* eslint-disable @typescript-eslint/naming-convention */
/*
   Copyright 2025 Bernhard Walter
  
   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at
  
      http://www.apache.org/licenses/LICENSE-2.0
  
   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
*/

import * as fs from "fs";
import * as os from "os";
import * as vscode from "vscode";
import { OCPCADViewer } from "./viewer";
import { createServer, Server } from "http";
import { WebSocket, WebSocketServer } from "ws";
import * as output from "./output";
import { StatusManagerProvider } from "./statusManager";
import { getPythonPath, getTempFolder } from "./utils";
import { removeState, getConfig } from "./state";
import { getAutomationShellConfig } from "./system/shell";
import { isModel, SelectionTracker } from "./viewerSelection";

/**
 * The modifier keys for the platform VS Code runs on - where the keys are
 * pressed, which with a remote kernel is not where Python runs.
 *
 * The setting holds one map per platform, "macOS" and "default", so that one
 * settings.json serves every machine Settings Sync copies it to, and so that
 * whoever reads it sees which platform gets what. `meta` rotates, hides and
 * isolates, and `metaKey` is the Win/Super key on Windows and Linux, which
 * the desktop takes for itself, so there `meta` and `alt` swap physical keys.
 * A flat map - the setting's shape before this - is taken as it is, on every
 * platform, as it always was.
 */
function modifierKeys(options: vscode.WorkspaceConfiguration): Record<string, string> {
    const configured = options.get<Record<string, any>>("modifier_keys") ?? {};
    if (configured["default"] == null && configured["macOS"] == null) {
        return configured;
    }
    if (process.platform === "darwin" && configured["macOS"] != null) {
        return configured["macOS"];
    }
    return configured["default"] ?? configured["macOS"];
}

var serverStarted = false;

interface Message {
    type: string;
    action: string;
    data: string | undefined;
}

/** What cad-studio said about the model it pushed. Known only while that model is the one on screen. */
export interface CadStudioModel {
    path: string;
    /** Repeated names are Screw(0), Screw(1) when true; Screw, Screw(2) when false. */
    pythonEnumeration: boolean;
    /** Fingerprint of the shown state, compared by cad-studio with the file's present state. */
    state: string;
}

export interface SelectionContext {
    activeFile?: string;
    cadStudioModel?: CadStudioModel;
    selectedShapeIDs: string[];
    selectedText: string;
    port: number;
}

export class OCPCADController {
    private static readonly contextEmitter = new vscode.EventEmitter<SelectionContext>();
    public static readonly onDidChangeContext: vscode.Event<SelectionContext> =
        OCPCADController.contextEmitter.event;
    // Fired when the viewer receives a new model: whatever was reviewed may no longer be what is shown.
    private static readonly modelEmitter = new vscode.EventEmitter<void>();
    public static readonly onDidReceiveModel: vscode.Event<void> = OCPCADController.modelEmitter.event;

    server: Server | undefined;
    wss: WebSocketServer | undefined;
    pythonListener: WebSocket | undefined;
    pythonBackendTerminal: vscode.Terminal | undefined;
    statusController: StatusManagerProvider;
    statusBarItem: vscode.StatusBarItem;
    view: vscode.Webview | undefined;
    port: number;
    // An object, not the string "{}": it is JSON.stringify'd into the status
    // reply, and a string would arrive in Python as a str where a dict is
    // expected - a show() before the webview has pushed its first status
    // would fail on it. An empty object is the honest answer instead: no
    // viewer has reported anything changed yet.
    viewer_message: Record<string, any> = {};
    activeFile: string | undefined = undefined;
    private cadStudioModel: CadStudioModel | undefined = undefined;
    private selection = new SelectionTracker();
    /** The newest model was too large to receive: the picture is an older one, whatever file is named next. */
    private modelRefused = false;
    splash: boolean = true;
    private webviewReady = false;
    private webviewReadyResolve: (() => void) | undefined;
    private webviewReadyPromise: Promise<void>;
    private backendHasRegistered = false;
    private lastContextKey = "";
    // The settings the open viewer was started with or last sent, so that a
    // change of the settings sends only what changed: sending all of them would
    // undo what the user changed at the viewer's toolbar.
    private viewerSettings: Record<string, any> | null = null;

    constructor(
        private context: vscode.ExtensionContext,
        port: number,
        statusController: StatusManagerProvider,
        statusBarItem: vscode.StatusBarItem
    ) {
        this.port = port;
        this.statusController = statusController;
        this.statusBarItem = statusBarItem;
        this.webviewReadyPromise = new Promise<void>((resolve) => {
            this.webviewReadyResolve = resolve;
        });
    }

    public isStarted(): boolean {
        return serverStarted;
    }

    public async waitForReady(timeoutMs = 5000): Promise<boolean> {
        if (this.webviewReady) {
            return true;
        }
        return await Promise.race([
            this.webviewReadyPromise.then(() => true),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs))
        ]);
    }

    public setActiveFile(filePath: string | undefined): void {
        if (this.activeFile === filePath) {
            return;
        }
        this.activeFile = filePath;
        this.emitContextIfChanged();
    }

    /**
     * A new model arrived. Until its sender says which file it is (`set_active_file`), nothing is known about
     * it: the file, the numbering and the selected IDs all belonged to the model before it.
     */
    public onModelMessage(data: string): void {
        this.modelRefused = false;
        this.activeFile = undefined;
        this.cadStudioModel = undefined;
        this.selection.newModel(isModel(data));
        OCPCADController.modelEmitter.fire();
        this.emitContextIfChanged();
    }

    /** A connection failed. A message above `maxPayload` is taken for a model that never reaches
     *  the page: its kind is not known, and forgetting the file of a good model is the safe mistake. */
    public onConnectionError(error: Error & { code?: string }): void {
        output.error(`OCPCADController.connection: ${error.message}`);
        if (error.code !== "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
            return;
        }
        this.modelRefused = true;
        this.activeFile = undefined;
        this.cadStudioModel = undefined;
        this.selection.newModel(false);
        this.emitContextIfChanged();
        vscode.window.showErrorMessage(
            "OCP CAD Viewer: a message above the 256 MB limit was not received. The view may still have the model before it; "
            + "show a smaller model before you select parts."
        );
    }

    /** The page was loaded (again): it shows the logo, and counts models and clicks from 1. */
    public onPageStarted(): void {
        this.selection = new SelectionTracker();
        this.modelRefused = false;
        this.activeFile = undefined;
        this.cadStudioModel = undefined;
        this.emitContextIfChanged();
    }

    /** A status message of the page: camera, tool, tree, and every click. */
    public onStatusMessage(message: Record<string, any>): void {
        this.viewer_message = message;
        this.selection.update(message.text);
        this.emitContextIfChanged();
    }

    /** `set_active_file` from Python: the file of the model just shown, and from cad-studio also its state.
     *  False: refused, the model of this file never arrived. */
    public onSetActiveFile(cmd: Record<string, any>): boolean {
        if (this.modelRefused) {
            return false;
        }
        const path = typeof cmd.path === "string" && cmd.path.trim() ? cmd.path : undefined;
        this.cadStudioModel =
            path !== undefined &&
            typeof cmd.python_enumeration === "boolean" &&
            typeof cmd.state === "string" &&
            cmd.state !== ""
                ? { path, pythonEnumeration: cmd.python_enumeration, state: cmd.state }
                : undefined;
        this.activeFile = path;
        this.emitContextIfChanged();
        return true;
    }

    /** The reply to Python's `status`: what the viewer reported, and what is known about the shown file. */
    public statusReply(): Record<string, any> {
        const msg = this.viewer_message ?? {};
        const text = typeof msg.text === "object" && msg.text !== null ? msg.text : {};
        return {
            ...msg,
            command: msg.command ?? "status",
            text: {
                ...text,
                // Not the page's own two fields: it sends them once, with the click, and for the measuring tools only.
                selectedShapeIDs: this.selection.ids,
                selectedText: this.selection.text,
                ...(this.activeFile ? { activeFile: this.activeFile } : {}),
                ...(this.cadStudioModel ? { cadStudioModel: this.cadStudioModel } : {})
            }
        };
    }

    private emitContextIfChanged(): void {
        const ctx = this.getSelectionContext();
        const key = JSON.stringify([
            ctx.activeFile ?? "",
            ctx.cadStudioModel ?? null,
            ctx.selectedShapeIDs,
            ctx.selectedText
        ]);
        if (key === this.lastContextKey) {
            return;
        }
        this.lastContextKey = key;
        OCPCADController.contextEmitter.fire(ctx);
    }

    public getSelectionContext(): SelectionContext {
        return {
            activeFile: this.activeFile,
            ...(this.cadStudioModel ? { cadStudioModel: this.cadStudioModel } : {}),
            selectedShapeIDs: this.selection.ids,
            selectedText: this.selection.text,
            port: this.port
        };
    }

    public async logo() {
        // Everything the webview cannot work out for itself, in one message:
        // where the resources are, and what the settings say. The page is a
        // static file - nothing is substituted into it - so this is the whole
        // of the handshake, and it ends with the splash on screen.
        //
        // The names are the renderer's, like everything else that crosses this
        // boundary. The splash model itself is ocp-viewer-core's and does not
        // travel: the webview has the core loaded and asks it by name.
        var conf = this.config();
        this.viewerSettings = conf;
        return await this.view?.postMessage({
            type: "init",
            paths: {
                style: this.resourceUri("three-cad-viewer", "dist", "three-cad-viewer.css"),
                renderer: this.resourceUri(
                    "three-cad-viewer",
                    "dist",
                    "three-cad-viewer.esm.js"
                ),
                core: this.resourceUri("ocp-viewer-core", "src", "index.js")
            },
            settings: {
                keymap: conf["modifier_keys"],
                theme: conf["theme"],
                treeWidth: conf["tree_width"],
                glass: conf["glass"],
                tools: conf["tools"],
                up: conf["up"],
                control: conf["control"]
            }
        });
    }

    /**
     * The settings changed: send the ones that differ to the open viewer.
     *
     * Once a model is shown, the viewer's reported state wins over the stored
     * settings at the next show, so a changed setting has to reach the viewer
     * itself. The page translates the names (ocp-viewer-core's `settings`
     * message) and applies what an open viewer can take; the rest applies with
     * the next model.
     */
    public async pushSettings() {
        if (this.view === undefined || this.viewerSettings === null) {
            return;
        }
        const next = this.config();
        const changed: Record<string, any> = {};
        for (const key of Object.keys(next)) {
            if (JSON.stringify(next[key]) !== JSON.stringify(this.viewerSettings[key])) {
                changed[key] = next[key];
            }
        }
        this.viewerSettings = next;
        if (Object.keys(changed).length === 0) {
            return;
        }
        output.debug(`OCPCADController.pushSettings: ${JSON.stringify(changed)}`);
        await this.view.postMessage({ type: "settings", config: changed });
    }

    private resourceUri(...segments: string[]): string {
        return this.view!.asWebviewUri(
            vscode.Uri.joinPath(this.context.extensionUri, "node_modules", ...segments)
        ).toString();
    }

    public config() {
        let options = vscode.workspace.getConfiguration("OcpCadViewer.view");

        const theme = options.get("theme");

        let c: Record<string, any> = {
            theme: theme,
            tree_width: options.get("tree_width"),
            control: options.get("orbit_control") ? "orbit" : "trackball",
            up: options.get("up"),
            glass: options.get("glass"),
            new_tree_behavior: options.get("new_tree_behavior"),
            tools: options.get("tools"),
            rotate_speed: options.get("rotate_speed"),
            zoom_speed: options.get("zoom_speed"),
            pan_speed: options.get("pan_speed"),
            cursor_pivot: options.get("cursor_pivot"),
            zoom_to_cursor: options.get("zoom_to_cursor"),
            axes: options.get("axes"),
            axes0: options.get("axes0"),
            black_edges: options.get("black_edges"),
            grid: [options.get("grid_XY"), options.get("grid_XZ"), options.get("grid_YZ")],
            center_grid: options.get("center_grid"),
            grid_font_size: options.get("grid_font_size"),
            collapse: options.get("collapse"),
            ortho: options.get("ortho"),
            ticks: options.get("ticks"),
            default_opacity: options.get("default_opacity"),
            reset_camera: options.get("reset_camera"),
            transparent: options.get("transparent"),
            explode: options.get("explode"),
            modifier_keys: modifierKeys(options)
        };
        options = vscode.workspace.getConfiguration("OcpCadViewer.render");
        c["angular_tolerance"] = options.get("angular_tolerance");
        c["deviation"] = options.get("deviation");
        c["default_color"] = options.get("default_color");
        c["default_edgecolor"] = options.get("default_edgecolor");
        c["default_facecolor"] = options.get("default_facecolor");
        c["default_thickedgecolor"] = options.get("default_thickedgecolor");
        c["default_vertexcolor"] = options.get("default_vertexcolor");
        c["ambient_intensity"] = options.get("ambient_intensity");
        c["direct_intensity"] = options.get("direct_intensity");
        c["metalness"] = options.get("metalness");
        c["roughness"] = options.get("roughness");
        c["python_enumeration"] = options.get("python_enumeration");
        c["_splash"] = this.splash;
        return c;
    }

    async start(column: number) {
        if (!serverStarted) {
            serverStarted = await this.startCommandServer();
            if (serverStarted) {
                output.debug("OCPCADController.start: Starting websocket server ...");
                await OCPCADViewer.createOrShow(this.context.extensionUri, this, column);
                let panel = OCPCADViewer.currentPanel;
                this.view = panel?.getView();
                if (this.view !== undefined) {
                    // The page is a static file: nothing is substituted into
                    // it, and what it cannot know arrives in the `init` message
                    // below. display.ts existed to do that substituting.
                    const htmlPath = vscode.Uri.joinPath(
                        this.context.extensionUri,
                        "resources",
                        "viewer.html"
                    );
                    OCPCADViewer.currentPanel?.update(
                        fs.readFileSync(htmlPath.fsPath, "utf8")
                    );

                    this.view.onDidReceiveMessage((message) => {
                        const msg = message;
                        if (msg.command === "status") {
                            this.onStatusMessage(message);
                        } else if (msg.command === "log") {
                            output.debug("Viewer.log: " + (msg.text ? msg.text : ""));
                        } else if (msg.command === "started") {
                            this.onPageStarted();
                            this.logo();
                            this.webviewReady = true;
                            this.webviewReadyResolve?.();
                            output.info("OCPCADController.start: Logo displayed ...");
                        } else {
                            output.info("OCPCADController.start: " + msg.text);
                        }
                        if (this.pythonListener !== undefined) {
                            output.debug("Sending message to python: " + message);
                            this.pythonListener.send(JSON.stringify(message));
                        } else {
                            this.notifyBackendMissing(msg);
                        }
                    });
                }
                output.debug("OCPCADController.start: Starting backend ...");
                await this.startBackend();
            }
        }
    }

    public startCommandServer(): Promise<boolean> {
        return new Promise<boolean>((resolve, reject) => {
            output.debug("OCPCADController.startCommandServer: Starting websocket server");
            const httpServer = createServer();
            const wss = new WebSocketServer({
                server: httpServer,
                maxPayload: 256 * 1024 * 1024,
                // Only Python talks to this socket: the user's scripts and the
                // measurement backend's listener, neither of which sends an
                // Origin header. The webview talks to the extension through
                // postMessage. An Origin therefore means a web page in some
                // browser, which could otherwise read the status, push models,
                // take the backend's place or have screenshots written to any
                // path.
                verifyClient: (info, done) => {
                    if (info.origin === undefined) {
                        done(true);
                    } else {
                        output.info(
                            `OCPCADController.startCommandServer: refused a connection from origin ${info.origin}`
                        );
                        done(false, 403, "Forbidden");
                    }
                }
            });
            this.wss = wss;

            wss.on("connection", (socket) => {
                // output.info("OCPCADController.connection: Client connected");

                // Without a listener an error would end the extension host.
                socket.on("error", (error) => this.onConnectionError(error));

                socket.on("message", (message) => {
                    try {
                        const raw_data = message.toString();
                        const messageType = raw_data.substring(0, 1);
                        output.debug(`OCPCADController.messages: message ${messageType} received`);
                        var data = message.toString().substring(2);
                        if (messageType === "C") {
                            var cmd = JSON.parse(data);
                            if (cmd === "status") {
                                socket.send(JSON.stringify(this.statusReply()));
                            } else if (cmd === "config") {
                                socket.send(JSON.stringify(this.config()));
                            } else if (cmd.type === "screenshot") {
                                this.view?.postMessage(JSON.stringify(cmd));
                            } else if (cmd.type === "set_relative_time") {
                                this.view?.postMessage(JSON.stringify(cmd));
                            } else if (cmd.type === "set_active_file") {
                                const ok = this.onSetActiveFile(cmd);
                                socket.send(
                                    JSON.stringify(ok ? { ok } : { ok, error: "a message above the size limit was not received" })
                                );
                            }
                        } else if (messageType === "D") {
                            output.debug("OCPCADController.messages: Received a new model");
                            output.debug(
                                "OCPCADController.messages: config=" + JSON.stringify(getConfig())
                            );
                            this.view?.postMessage(data);
                            output.debug("OCPCADController.messages: Posted model to view");
                            this.onModelMessage(data);
                            if (this.splash) {
                                this.splash = false;
                            }
                        } else if (messageType === "S") {
                            output.debug("OCPCADController.messages: Received a config");
                            this.view?.postMessage(data);
                            output.debug("OCPCADController.messages: Posted config to view");
                        } else if (messageType === "L") {
                            this.pythonListener = socket;
                            this.backendHasRegistered = true;
                            output.debug(`OCPCADController.messages: ${data} registered`);
                        } else if (messageType === "B") {
                            if (this.pythonListener !== undefined) {
                                this.pythonListener.send(data);
                                socket.send(JSON.stringify({ ok: true }));
                                output.debug(
                                    "OCPCADController.messages: Model data sent to the backend"
                                );
                            } else {
                                socket.send(JSON.stringify({ ok: false, reason: "no_backend" }));
                                output.debug(
                                    "OCPCADController.messages: B-message dropped — no backend listener"
                                );
                            }
                        } else if (messageType === "R") {
                            this.view?.postMessage(data);
                            output.debug("OCPCADController.messages: Backend response received.");
                        }
                    } catch (error: any) {
                        output.error(`Server error: ${error.message}`);
                    }
                });

                socket.on("close", () => {
                    // output.info(
                    //     "OCPCADController.connection: Client disconnected"
                    // );
                    if (this.pythonListener === socket) {
                        this.pythonListener = undefined;
                        output.debug("Listener deregistered");
                    }
                });
            });

            wss.on("error", (error) => {
                output.error(
                    `OCPCADController.startCommandServer: : Server error: ${error.message}`
                );
            });

            httpServer.on("error", (error) => {
                output.error(
                    `OCPCADController.startCommandServer: : Server error: ${error.message}`
                );
                resolve(false);
            });

            // Loopback only: without a host Node listens on every interface,
            // and anyone on the same network could reach the socket. The
            // Python clients connect to 127.0.0.1 (ocp-viewer-core's
            // DEFAULT_HOST).
            httpServer.listen(this.port, "127.0.0.1", () => {
                output.info(
                    `OCPCADController.startCommandServer: Server listening on port ${this.port}`
                );
                this.server = httpServer;
                resolve(true);
            });
        });
    }

    /**
     * Starts the python backend server
     */
    public async startBackend() {
        let cwd = getTempFolder();
        output.debug(`Backend.startBackend: Use folder ${cwd}`);

        let python = await getPythonPath();
        output.debug(`Backend.startBackend: Use python interpeter ${python}`);

        const shellConfig = getAutomationShellConfig();
        let pythonBackendTerminal = vscode.window.createTerminal({
            name: "OCP backend",
            cwd: cwd,
            // Prevent VS Code from restoring this terminal across window
            // reloads. Without this, the panel reappears with replayed
            // scrollback and a fresh shell, looking like a leftover backend.
            isTransient: true,
            ...shellConfig
        });
        pythonBackendTerminal.show();
        output.debug("Backend.startBackend: Terminal started");

        const delay = vscode.workspace.getConfiguration("OcpCadViewer.advanced")["terminalDelay"];
        const autohide =
            vscode.workspace.getConfiguration("OcpCadViewer.advanced")["autohideTerminal"];
        setTimeout(() => {
            output.debug(`Backend.startBackend: Starting Python backend with delay ${delay}`);
            const shellCommandPrefix =
                vscode.workspace.getConfiguration("OcpCadViewer.advanced")["shellCommandPrefix"];
            pythonBackendTerminal.sendText(
                `${shellCommandPrefix}"${python}" -m ocp_vscode --backend --port ${this.port}`
            );
            if (autohide) {
                pythonBackendTerminal.hide();
            }
            output.info("Backend.startBackend: Python backend running");
        }, delay);
        this.pythonBackendTerminal = pythonBackendTerminal;
    }

    private notifyBackendMissing(message: any) {
        const command = message?.command;

        // log/started are viewer-internal events; never relevant.
        if (command === "log" || command === "started") {
            return;
        }

        // Suppress until the backend has connected at least once: avoids the
        // false alarm during the startup window where the viewer is up but
        // the python backend hasn't yet sent its "L" registration.
        if (!this.backendHasRegistered) {
            return;
        }

        // `status` is dual-purpose: it carries camera updates (every frame
        // while the user pans/orbits) AND click/tool events (activeTool,
        // selectedShapeIDs). Only the latter is a backend request. Without
        // this discrimination we'd dialog-spam on every camera frame.
        if (command === "status") {
            const text = message?.text;
            const isClickIntent =
                text !== null &&
                typeof text === "object" &&
                ("activeTool" in text || "selectedShapeIDs" in text);
            if (!isClickIntent) {
                return;
            }
        }

        vscode.window.showErrorMessage(
            `OCP CAD Viewer: backend on port ${this.port} is not connected. ` +
                `Restart it in the OCP backend terminal, or reopen the viewer.`
        );
    }

    public async stopCommandServer(): Promise<boolean> {
        // Force-terminate live WS clients first; otherwise httpServer.close()
        // waits forever for long-lived connections to drain.
        if (this.wss !== undefined) {
            for (const client of this.wss.clients) {
                try {
                    client.terminate();
                } catch {
                    /* ignore */
                }
            }
            await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
            this.wss = undefined;
        }

        if (this.server === undefined) {
            return false;
        }
        return new Promise<boolean>((resolve) => {
            this.server!.close((error) => {
                if (error) {
                    output.error(
                        `OCPCADController.stopCommandServer: Server error ${error.message}`
                    );
                    resolve(false);
                } else {
                    resolve(true);
                }
            });
            this.server = undefined;
        });
    }

    public async dispose() {
        if (!serverStarted) {
            return;
        }
        serverStarted = false;
        output.debug("OCPCADController.dispose");

        // Polite stop is best-effort; closing the WS below is what actually
        // unblocks Python's recv() and lets it exit cleanly via its
        // `except Exception: break` path in comms.py.
        try {
            this.pythonListener?.send('{"command": "stop"}');
        } catch {
            /* ignore */
        }

        await this.stopCommandServer();

        this.pythonBackendTerminal?.dispose();
        this.pythonBackendTerminal = undefined;

        await removeState(this.port);
        this.statusController.refresh("<none>");
        this.statusBarItem.hide();
        output.info("OCPCADController.dispose: Server is shut down");
    }
}

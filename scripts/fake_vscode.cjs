"use strict";
// A small fake of the "vscode" module for the unit tests. Requiring this file installs it.

const Module = require("module");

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

module.exports = { getFake: () => Module._load("vscode") };

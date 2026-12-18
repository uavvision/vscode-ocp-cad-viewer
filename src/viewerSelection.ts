/*
   What the user has marked in the 3D view, read from the status messages of the page.

   The page reports a click in three ways (ocp-viewer-core `notify.js`, three-cad-viewer 5.2):
   - `selected`, the Select tool: {"/Base/box/faces": [3, 5]}, with the counter `selection_seq`;
   - `lastPick`, a double-click on a part, face or tree label, with the counter `pick_seq`;
   - `selectedShapeIDs`, the measuring tools: IDs and a trailing boolean (the shift key), only in the one message.
   The first two come again with every later message (a camera move too), so only a moved counter is a new click.
   `model_seq` counts the models the page has drawn: with several models on their way, a click can be on an older one.
*/

const COMPONENT = /^(.*)\/(faces|edges|vertices|solids)\/\2_\d+$/;

/** An ID cad-studio understands: a part, or one of its faces. An edge, a vertex or a solid stands for its part. */
function usableId(component: string): string {
    const match = COMPONENT.exec(component);
    return match === null || match[2] === "faces" ? component : match[1];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `{"/box/faces": [3]}` as `/box/faces/faces_3`; a whole solid `{"/box/solids": [0]}` as `/box`. */
export function selectedIds(selected: unknown): string[] {
    if (!isRecord(selected)) {
        return [];
    }
    const ids: string[] = [];
    for (const [key, indices] of Object.entries(selected)) {
        const kind = key.slice(key.lastIndexOf("/") + 1);
        for (const index of Array.isArray(indices) ? indices : []) {
            ids.push(usableId(`${key}/${kind}_${index}`));
        }
    }
    return [...new Set(ids)];
}

const SMALL_MESSAGE = 1024 * 1024;
const TAIL = 64 * 1024;

/** Does the page count this message as a model? The same rule as its own (ocp-viewer-core `page.js`). */
export function isModel(data: string): boolean {
    if (data.length > SMALL_MESSAGE) {
        // Parsing it would block the extension host. The sender writes the type after the data, near the end.
        return !/"type"\s*:\s*"animation"/.test(data.slice(-TAIL));
    }
    try {
        const message = JSON.parse(data);
        return message?.type === "data" && message?.data?.shapes?.parts?.length > 0;
    } catch {
        return false;
    }
}

/** Belongs to one page: make a new one when the page starts again, as its counters do. */
export class SelectionTracker {
    private current: string[] = [];
    private currentText = "";
    private measuring = false;
    private selectionSeq: unknown;
    private pickSeq: unknown;
    private drawnModel: unknown;
    private sentModels = 0;
    /** The page has reported something. A model sent before that may be lost, and a lost one must not be waited for.
     *  Two models sent before it (about 0.1 s) are not told apart until the second is drawn. */
    private listening = false;

    get ids(): string[] {
        return [...this.current];
    }

    get text(): string {
        return this.currentText;
    }

    /** A model message goes to the page. `counted`: the page will count it, see `isModel`. */
    public newModel(counted = true): void {
        this.sentModels += counted && this.listening ? 1 : 0;
        this.set([], "", false);
    }

    /** Take in one status message of the page. */
    public update(text: unknown): void {
        if (!isRecord(text)) {
            return;
        }
        this.listening = true;
        const newSelection = text.selection_seq !== undefined && text.selection_seq !== this.selectionSeq;
        const newPick = text.pick_seq !== undefined && text.pick_seq !== this.pickSeq;
        this.selectionSeq = text.selection_seq ?? this.selectionSeq;
        this.pickSeq = text.pick_seq ?? this.pickSeq;
        if (text.model_seq !== this.drawnModel) {
            this.drawnModel = text.model_seq;
            this.set([], "", false);
        }
        const drawn = typeof text.model_seq === "number" ? text.model_seq : 0;
        if (drawn < this.sentModels) {
            return; // the picture is older than the newest model, and so is a click on it
        }
        this.sentModels = drawn;

        if (Array.isArray(text.selectedShapeIDs)) {
            const ids = text.selectedShapeIDs.filter((id): id is string => typeof id === "string");
            // The measuring tool going off reports an empty list; that does not undo a click made with another tool.
            if (ids.length > 0 || this.measuring) {
                this.set([...new Set(ids.map(usableId))], "", ids.length > 0);
            }
        }
        const pick = isRecord(text.lastPick) ? text.lastPick.component : undefined;
        if (newPick && typeof pick === "string") {
            this.set([usableId(pick)], "", false);
        }
        if (newSelection) {
            const ids = selectedIds(text.selected);
            // An empty selection (tool off, Escape) clears what the Select tool marked, also after a pick.
            this.set(ids, typeof text.selectedText === "string" ? text.selectedText : "", false);
        }
    }

    private set(ids: string[], text: string, measuring: boolean): void {
        this.current = ids;
        this.currentText = text;
        this.measuring = measuring;
    }
}

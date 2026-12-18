import * as fs from "fs";

/** Modification time and size of a file: enough to see that its content may have changed. */
export interface FileStamp {
    mtimeMs: number;
    size: number;
}

export function stampOf(file: string | undefined): FileStamp | undefined {
    if (!file) {
        return undefined;
    }
    try {
        const st = fs.statSync(file);
        return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
        return undefined;
    }
}

/** A file that cannot be read counts as changed. */
export function sameStamp(a: FileStamp | undefined, b: FileStamp | undefined): boolean {
    return a !== undefined && b !== undefined && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

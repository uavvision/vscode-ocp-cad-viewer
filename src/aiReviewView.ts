/*
   Turns a review bundle from the cad-studio engine into plain rows for the panel. The panel shows every value as
   text. Green ("ok") is produced only for checks.status == "ok". A field the engine did not send is shown as
   missing, never as fine. Shared format: cad-studio docs/todo.md, "Shared format: the review bundle".
*/

export type CheckLevel = "ok" | "problems" | "not_checked" | "unknown";

export interface ReviewRow {
    label: string;
    value: string;
    mono?: boolean;
}

export interface ReviewLink {
    label: string;
    url: string;
}

export interface ReviewView {
    rows: ReviewRow[];
    links: ReviewLink[];
    check: { level: CheckLevel; text: string };
    notes: number;
}

const NOT_REPORTED = "not reported by the engine";

function num(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function axes(v: unknown): string | undefined {
    if (!Array.isArray(v) || v.length !== 3) {
        return undefined;
    }
    const n = v.map(num);
    return n.some((x) => x === undefined) ? undefined : n.map((x) => (x as number).toFixed(1)).join(" x ") + " mm";
}

function roundText(v: unknown): string {
    const n = num(v);
    return n === undefined ? "?" : String(Number(n.toFixed(3)) + 0);
}

function text(v: unknown): string | undefined {
    return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function gradeText(g: unknown): string {
    const t = text(g);
    if (t === undefined) {
        return `unknown (${NOT_REPORTED})`;
    }
    return t === "base_file" ? "from base file" : t;
}

function sizeRows(element: any): ReviewRow[] {
    const size = element?.size;
    const rows: ReviewRow[] = [];
    const own = axes(size?.own_axes_mm);
    const asm = axes(size?.assembly_axes_mm);
    const fallback = axes(element?.summary?.bbox_size);
    rows.push({ label: "Size, own axes", value: own ?? `unknown (${NOT_REPORTED})` });
    rows.push({
        label: "Size, assembly axes",
        value: asm ?? (fallback ? `${fallback} (bounding box only)` : `unknown (${NOT_REPORTED})`)
    });
    const vol = num(size?.volume_mm3);
    rows.push({ label: "Volume", value: vol !== undefined ? `${Math.round(vol)} mm3` : "unknown" });
    const mass = num(size?.mass_g);
    rows.push({ label: "Mass", value: mass !== undefined ? `${mass} g` : "unknown" });
    return rows;
}

function faceRow(element: any): ReviewRow | undefined {
    const f = element?.face;
    if (!f || typeof f !== "object") {
        return undefined;
    }
    const parts: string[] = [`face ${f.index ?? "?"}`];
    const area = num(f.area_mm2);
    if (area !== undefined) {
        parts.push(`area ${area.toFixed(1)} mm2`);
    }
    const c = axes(f.center);
    if (c) {
        parts.push(`center ${c.replace(" mm", "")}`);
    }
    if (Array.isArray(f.normal)) {
        parts.push(`normal ${f.normal.map((x: unknown) => roundText(x)).join(", ")}`);
    }
    return { label: "Clicked face", value: parts.join("; ") };
}

function originText(element: any): string {
    const o = element?.origin;
    if (!o || typeof o !== "object") {
        return `unknown (${NOT_REPORTED})`;
    }
    const where = text(o.instance_id) ?? text(o.path) ?? "";
    return `${String(o.kind ?? "unknown")}${where ? " " + where : ""}`;
}

function isHttpUrl(u: string): boolean {
    return /^https?:\/\//i.test(u.trim());
}

/** Links and rows for them. The names say what the engine recorded, not what the page is. */
function linkRows(bundle: any): { links: ReviewLink[]; rows: ReviewRow[] } {
    const cp = bundle?.installed_part?.catalog_part;
    const links: ReviewLink[] = [];
    const rows: ReviewRow[] = [];
    const seen = new Set<string>();
    let shopPage = false;
    const add = (label: string, url: unknown, isShop = false) => {
        const u = text(url)?.trim();
        if (!u || seen.has(u)) {
            return;
        }
        seen.add(u);
        if (isHttpUrl(u)) {
            links.push({ label, url: u });
            shopPage = shopPage || isShop;
        } else {
            rows.push({ label: label + " (not an http(s) link, not opened)", value: u, mono: true });
        }
    };
    if (cp) {
        add(`Product or shop page (${text(cp.vendor) ?? text(cp.mpn) ?? "catalog"})`, cp.url, true);
        for (const s of Array.isArray(cp.sources) ? cp.sources : []) {
            add(`Product or shop page (${text(s?.marketplace) ?? "source"})`, s?.url, true);
            add("Datasheet", s?.datasheet_url);
            add("CAD file", s?.cad_url);
        }
    }
    if (!shopPage) {
        rows.push({ label: "Product or shop page", value: "none recorded" });
    }
    return { links, rows };
}

export function describeChecks(bundle: any): ReviewView["check"] {
    const c = bundle?.checks;
    const reason = text(c?.reason);
    const withReason = (s: string) => (reason ? `${s}: ${reason}` : s);
    const p = num(c?.pairs_checked);
    const u = num(c?.pairs_unknown);
    const pairs = p !== undefined || u !== undefined ? ` (${p ?? "?"} pairs checked, ${u ?? "?"} unknown)` : "";
    switch (c?.status) {
        case "ok":
            if (u !== undefined && u > 0) {
                return { level: "unknown", text: withReason(`Checks ok, but ${u} pairs unknown`) + pairs };
            }
            return { level: "ok", text: withReason("Checks OK") + pairs };
        case "problems":
            return { level: "problems", text: withReason("Problems found") + pairs };
        case "unknown":
            return { level: "unknown", text: withReason("Check result unknown") + pairs };
        case "not_checked":
            return { level: "not_checked", text: withReason("Not checked") + pairs };
    }
    if (c && c.status !== undefined && c.status !== null) {
        const shown = typeof c.status === "string" ? c.status : JSON.stringify(c.status);
        return { level: "unknown", text: withReason(`Unrecognised check status "${shown}"`) + pairs };
    }
    return { level: "not_checked", text: "Not checked: this engine does not report check results (older engine?)" };
}

/** What a prompt may say about the review: the part, and the state of its checks. */
export function summarizeReview(bundle: any): Record<string, unknown> | null {
    const s = bundle?.element?.summary;
    if (!s) {
        return null;
    }
    return {
        part_path: text(s.path) ?? null,
        bbox_size: s.bbox_size,
        face_count: s.face_count,
        installed_part_id: bundle?.installed_part?.catalog_part?.id,
        checks_status: describeChecks(bundle).level
    };
}

export function describeReview(bundle: any): ReviewView {
    const element = bundle?.element;
    const rows: ReviewRow[] = [];
    const path = text(element?.summary?.path);
    rows.push({ label: "Part", value: path ?? `unknown (${NOT_REPORTED})`, mono: true });
    rows.push(...sizeRows(element));
    rows.push({ label: "Grade", value: gradeText(element?.grade) });
    rows.push({ label: "Origin", value: originText(element) });
    const face = faceRow(element);
    if (face) {
        rows.push(face);
    }
    const fc = num(element?.summary?.face_count);
    if (fc !== undefined) {
        rows.push({ label: "Faces", value: String(fc) });
    }
    const cp = bundle?.installed_part?.catalog_part;
    if (cp) {
        rows.push({ label: "Catalog", value: `${cp.name ?? "?"} (${cp.id ?? "?"})` });
    }
    const lk = linkRows(bundle);
    rows.push(...lk.rows);
    const links = lk.links;
    return {
        rows,
        links,
        check: describeChecks(bundle),
        notes: Array.isArray(bundle?.review_notes) ? bundle.review_notes.length : 0
    };
}

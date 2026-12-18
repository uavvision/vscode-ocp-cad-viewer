/*
   The deep link that opens Claude Code with a prompt filled in:
   <scheme>://anthropic.claude-code/open?prompt=...

   Facts from the Claude Code extension (2.1.352, extension.js, registerUriHandler -> kyt/Mwr/xyt):
   - The handler receives vscode.Uri.query, which VS Code has already percent-decoded once.
   - It then takes `prompt=` up to the next `&session=` or `&windowId=`, turns "+" into a space when the text has no
     space, and decodes every valid %XX run a second time.
   - The prompt is trimmed, hidden characters are removed, and runs of blank lines are collapsed. A prompt that starts
     with "/" is treated as a command.
   - No length limit: only above 1000 characters a notice says to scroll and review. The text is never sent by itself.
   So the query given to vscode.Uri.from must be written for that second decoding: "%", "&" and "+" are escaped once
   inside it, and vscode.Uri.toString then does the first encoding. Never pass a pre-encoded string to Uri.parse.
*/

export const CLAUDE_CODE_EXTENSION_ID = "anthropic.claude-code";

/** Longest encoded link we try. The extension has no limit; operating systems and shells do. */
export const MAX_LINK_CHARS = 6000;

/** The query as the Claude Code handler sees it after VS Code decoded the link once. */
export function claudePromptQuery(prompt: string): string {
    const escaped = prompt.replace(/%/g, "%25").replace(/&/g, "%26").replace(/\+/g, "%2B");
    return `prompt=${escaped}`;
}

/** What the Claude Code handler makes of a decoded query: a copy of its parsing, used by the tests. */
export function claudeParsePrompt(decodedQuery: string): string | undefined {
    const m = /(?:^|&)prompt=(.*?)(?=&(?:session|windowId)=|$)/s.exec(decodedQuery);
    if (!m) {
        return undefined;
    }
    const t = m[1];
    return (t.includes(" ") ? t : t.replace(/\+/g, " ")).replace(
        /%[0-9a-f]{2}(?:%[89ab][0-9a-f])*/gi,
        (r) => {
            try {
                return decodeURIComponent(r);
            } catch {
                return r;
            }
        }
    );
}

export interface LinkUri {
    toString(skipEncoding?: boolean): string;
}

export interface UriFactory {
    from(c: { scheme: string; authority: string; path: string; query: string }): LinkUri;
}

export type ClaudeLink =
    | { kind: "full"; uri: LinkUri; length: number }
    | { kind: "empty"; uri: LinkUri; length: number };

/** Link with the prompt, or, when it would be too long, a link that only opens Claude Code. */
export function buildClaudeLink(uriFactory: UriFactory, scheme: string, prompt: string): ClaudeLink {
    const make = (query: string) =>
        uriFactory.from({ scheme, authority: CLAUDE_CODE_EXTENSION_ID, path: "/open", query });
    const full = make(claudePromptQuery(prompt));
    const length = full.toString().length;
    if (length <= MAX_LINK_CHARS) {
        return { kind: "full", uri: full, length };
    }
    const bare = make("");
    return { kind: "empty", uri: bare, length: bare.toString().length };
}

/*
   The deep link that opens Claude Code with a prompt filled in:
   <scheme>://anthropic.claude-code/open?prompt=...

   Facts from the Claude Code extension (2.1.352, extension.js, registerUriHandler -> kyt/Mwr/xyt):
   - The handler receives vscode.Uri.query, which VS Code has already percent-decoded once.
   - It then takes `prompt=` up to the next `&session=` or `&windowId=`, turns "+" into a space when the text has no
     space, and decodes every valid %XX run a second time.
   - The prompt is trimmed, hidden characters are removed, and runs of blank lines are collapsed. A prompt that starts
     with "/" is treated as a command, so the packet we send always starts with a word (see buildAiPromptPacket).
   - No length limit: only above 1000 characters a notice says to scroll and review. The text is never sent by itself.
   So the query given to vscode.Uri.from must be written for that second decoding: "%", "&" and "+" are escaped once
   inside it, and vscode.Uri.toString then does the first encoding. Never pass a pre-encoded string to Uri.parse.
*/

export const CLAUDE_CODE_EXTENSION_ID = "anthropic.claude-code";

/**
   Longest prompt, in characters, that we put into a link. The link stays inside VS Code (it goes to the extension
   host, not through the operating system) and the extension has no limit, so this is a precaution, not a known
   limit. Provisional: measure by hand how long a prompt the real handler takes, then set the number.
*/
export const MAX_LINK_PROMPT_CHARS = 8000;

/** The query as the Claude Code handler sees it after VS Code decoded the link once. */
export function claudePromptQuery(prompt: string): string {
    const escaped = prompt.replace(/%/g, "%25").replace(/&/g, "%26").replace(/\+/g, "%2B");
    return `prompt=${escaped}`;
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
    const length = [...prompt].length;
    if (length <= MAX_LINK_PROMPT_CHARS) {
        return { kind: "full", uri: make(claudePromptQuery(prompt)), length };
    }
    return { kind: "empty", uri: make(""), length };
}

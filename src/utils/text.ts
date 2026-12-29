const ELLIPSIS = "...";

// Anchored so the whole input has to be emoji (optionally more than one codepoint, e.g. flags,
// or with a trailing variation selector/ZWJ) rather than merely containing one somewhere -
// otherwise setemojiHandler would happily store an entire sentence as someone's status emoji.
export function isEmoji(message: string): boolean {
    // The variation selector/ZWJ are kept out of the character class (as a separate alternative
    // instead) since combining marks inside a class trip eslint's no-misleading-character-class.
    return /^(?:[\u{1f300}-\u{1f5ff}\u{1f900}-\u{1f9ff}\u{1fa00}-\u{1faff}\u{1f600}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{2600}-\u{26ff}\u{2700}-\u{27bf}\u{1f191}-\u{1f251}\u{1f004}\u{1f0cf}\u{1f170}-\u{1f171}\u{1f17e}-\u{1f17f}\u{1f18e}\u{3030}\u{2b50}\u{2b55}\u{2934}-\u{2935}\u{2b05}-\u{2b07}\u{2b1b}-\u{2b1c}\u{3297}\u{3299}\u{303d}\u{00a9}\u{00ae}\u{2122}\u{23f3}\u{24c2}\u{23e9}-\u{23ef}\u{25b6}\u{23f8}-\u{23fa}]|\u{fe0f}|\u{200d})+$/u.test(
        message
    );
}

export function escapeHtml(text: string): string {
    return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function equalsIns(str1: Nullable<string>, str2: Nullable<string>): boolean {
    return str1?.toLowerCase() === str2?.toLowerCase();
}

export function cropStringAtSpace(str: string, maxLength = 30) {
    if (str.length <= maxLength) return str;

    const shortenedStr = str.slice(0, maxLength - ELLIPSIS.length);
    const spaceIndex = shortenedStr.lastIndexOf(" ");

    if (spaceIndex !== -1) return shortenedStr.slice(0, spaceIndex);

    return shortenedStr + ELLIPSIS;
}

export function chunkSubstr(str: string, size: number) {
    const chunks = [];

    if (str.length < size) return [str];

    while (str.length > 0) {
        const tmp = str.substring(0, size);
        const indexOfLastNewLine = tmp.lastIndexOf("\n");
        const chunkLength = indexOfLastNewLine > 0 ? indexOfLastNewLine + 1 : size;
        chunks.push(tmp.substring(0, chunkLength));
        str = str.substring(chunkLength);
    }

    return chunks;
}

export function splitAtParagraphs(text: string, limit: number): string[] {
    const parts: string[] = [];

    while (text.length > limit) {
        const prefix = text.slice(0, limit);
        const paragraphEnd = prefix.lastIndexOf("\n\n");
        const lineEnd = prefix.lastIndexOf("\n");
        let end = limit;
        if (paragraphEnd > 0) end = paragraphEnd + 2;
        else if (lineEnd > 0) end = lineEnd + 1;
        // Keep a UTF-16 surrogate pair together when cutting a long single line.
        if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        parts.push(text.slice(0, end));
        text = text.slice(end);
    }

    parts.push(text);
    return parts;
}

export function replaceUnsafeSymbolsForAscii(message: string) {
    return message
        .replace(/\[.+?\]/, "")
        .replaceAll(/[💸💎🥇🥈🥉] /gu, "")
        .replaceAll(/[#|`]/g, "")
        .replaceAll(/\(.*?\)/g, "")
        .replaceAll("-", "\u002D")
        .replaceAll("\n", " ");
}

export function safeJsonParse<T>(str: string) {
    try {
        return JSON.parse(str) as T;
    } catch {
        return;
    }
}

export function safeJsonStringify(obj: unknown) {
    try {
        return JSON.stringify(obj);
    } catch {
        return;
    }
}

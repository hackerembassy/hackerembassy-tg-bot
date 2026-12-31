import { compose } from "node:stream";

import split2 from "split2";

export type DeltaStream = AsyncIterable<DeltaObject>;

export type DeltaObject = {
    response?: string;
    scope?: string;
    done: boolean;
    error?: string;
};

export const MODEL_NOT_FOUND_ERROR = "Model not found";

type ChatCompletionChoice = {
    index?: number;
    delta?: {
        content?: string | null;
        reasoning?: string | null;
        reasoning_content?: string | null;
        tool_calls?: unknown[];
        function_call?: unknown;
    };
    finish_reason?: string | null;
};

type ChatCompletionFrame = {
    choices?: Array<ChatCompletionChoice | null> | null;
    detail?: unknown;
    error?: { message?: string } | string;
};

type CompletionEvent = { kind: "choice"; choice: ChatCompletionChoice } | { kind: "error"; message: string } | { kind: "done" };

// Some reasoning models embed thinking in the content field instead of sending it
// separately. Hold a possible partial tag until the next delta disambiguates it.
export class VisibleAnswer {
    private pending = "";
    private thinking = false;
    private codeDelimiter = 0;
    private backtickRun = 0;
    private backslashRun = 0;

    private endBacktickRun(): void {
        if (!this.backtickRun) return;
        if (!this.codeDelimiter) this.codeDelimiter = this.backtickRun;
        else if (this.codeDelimiter === this.backtickRun) this.codeDelimiter = 0;
        this.backtickRun = 0;
    }

    private trackCode(text: string): void {
        for (const [run] of text.matchAll(/`+|\\+|[^`\\]+/g)) {
            if (run.startsWith("`")) {
                // Backslash escapes apply outside code spans, including across deltas.
                const escaped = !this.codeDelimiter && !this.backtickRun && this.backslashRun % 2 === 1;
                this.backtickRun += run.length - Number(escaped);
                this.backslashRun = 0;
            } else {
                this.endBacktickRun();
                this.backslashRun = run.startsWith("\\") ? this.backslashRun + run.length : 0;
            }
        }
    }

    finish(): string {
        return this.thinking ? "" : this.pending;
    }

    private consumeReasoningTag(index: number, length: number): string {
        const end = index + length;
        const prefix = this.pending.slice(0, index);
        const tag = this.pending.slice(index, end);
        this.pending = this.pending.slice(end);

        if (this.thinking) {
            this.thinking = false;
            return "";
        }

        this.trackCode(prefix);
        this.endBacktickRun();
        this.backslashRun = 0;
        if (this.codeDelimiter) return prefix + tag;

        this.thinking = true;
        return prefix;
    }

    private consumeTextBeforePartialTag(tag: string): string {
        let suffixLength = Math.min(this.pending.length, tag.length - 1);
        while (suffixLength > 0 && this.pending.slice(-suffixLength).toLowerCase() !== tag.slice(0, suffixLength)) {
            suffixLength--;
        }

        const end = this.pending.length - suffixLength;
        const text = this.pending.slice(0, end);
        this.pending = this.pending.slice(end);
        if (this.thinking) return "";

        this.trackCode(text);
        return text;
    }

    push(content: string): string {
        this.pending += content;
        let visible = "";

        while (this.pending) {
            const tag = this.thinking ? "</think>" : "<think>";
            // Match in the original string so Unicode case mappings cannot shift the slice offsets.
            const index = this.pending.search(this.thinking ? /<\/think>/i : /<think>/i);
            if (index === -1) return visible + this.consumeTextBeforePartialTag(tag);
            visible += this.consumeReasoningTag(index, tag.length);
        }

        return visible;
    }
}

export function completionError(finishReason: string | null | undefined): string | undefined {
    if (finishReason === "length") return "LLM reached its output limit before finishing";
    if (finishReason === "content_filter") return "LLM response was stopped by a content filter";
    return undefined;
}

// SSE joins every data field in an event with a newline. Some older gateways
// omit the final blank line, so flush their last event at EOF as well.
async function* readCompletionEvents(body: NodeJS.ReadableStream): AsyncIterable<string> {
    let data: string[] = [];

    for await (const input of compose(body, split2())) {
        const line = String(input);
        if (!line) {
            if (data.length > 0) yield data.join("\n");
            data = [];
        } else if (line.startsWith("data:")) {
            data.push(line.slice("data:".length).replace(/^ /, ""));
        } else if (line === JSON.stringify({ detail: MODEL_NOT_FOUND_ERROR })) {
            yield line;
        }
    }
    if (data.length > 0) yield data.join("\n");
}

function parseCompletionFrame(data: string): ChatCompletionFrame | undefined {
    try {
        const frame = JSON.parse(data) as ChatCompletionFrame | null;
        if (!frame || typeof frame !== "object") return undefined;
        if (frame.choices !== null && frame.choices !== undefined && !Array.isArray(frame.choices)) return undefined;
        return frame;
    } catch {
        return undefined;
    }
}

function parseCompletionEvent(event: string): CompletionEvent | undefined {
    const data = event.trim();
    if (!data) return undefined;
    if (data === "[DONE]") return { kind: "done" };

    const frame = parseCompletionFrame(data);
    if (!frame) return { kind: "error", message: "Invalid LLM stream frame" };
    if (frame.error || frame.detail) {
        const message = typeof frame.error === "string" ? frame.error : (frame.error?.message ?? frame.detail);
        return { kind: "error", message: message === MODEL_NOT_FOUND_ERROR ? MODEL_NOT_FOUND_ERROR : "LLM stream failed" };
    }

    const choice = frame.choices?.find(entry => entry !== null && (entry.index ?? 0) === 0);
    return choice ? { kind: "choice", choice } : undefined;
}

function finishAnswer(answer: VisibleAnswer, visible = ""): DeltaObject {
    const response = visible + answer.finish();
    return response ? { response, done: true } : { done: true };
}

function finishStream(
    event: Exclude<CompletionEvent, { kind: "choice" }>,
    answer: VisibleAnswer,
    unfinishedToolCall: boolean
): DeltaObject {
    if (event.kind === "error") return { done: true, error: event.message };
    if (unfinishedToolCall) return { done: true, error: "LLM ended with a tool call instead of an answer" };
    return finishAnswer(answer);
}

function hasModelProgress(delta: ChatCompletionChoice["delta"]): boolean {
    return Boolean(
        delta?.content || delta?.reasoning || delta?.reasoning_content || delta?.tool_calls?.length || delta?.function_call
    );
}

function readChoice(answer: VisibleAnswer, choice: ChatCompletionChoice): DeltaObject | undefined {
    const { delta, finish_reason } = choice;
    const error = completionError(finish_reason);
    if (error) return { done: true, error };

    const visible = typeof delta?.content === "string" ? answer.push(delta.content) : "";
    if (finish_reason === "stop") return finishAnswer(answer, visible);
    return visible ? { response: visible, done: false } : undefined;
}

export async function* readChatCompletionStream(body: NodeJS.ReadableStream, onProgress?: () => void): DeltaStream {
    let unfinishedToolCall = false;
    const answer = new VisibleAnswer();

    for await (const rawEvent of readCompletionEvents(body)) {
        const event = parseCompletionEvent(rawEvent);
        if (!event) continue;
        if (event.kind !== "choice") {
            yield finishStream(event, answer, unfinishedToolCall);
            return;
        }

        const { choice } = event;
        if (hasModelProgress(choice.delta)) onProgress?.();
        unfinishedToolCall ||= choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call";

        const chunk = readChoice(answer, choice);
        if (!chunk) continue;
        yield chunk;
        if (chunk.done) return;
    }

    yield { done: true, error: "LLM stream ended before completion" };
}

// Count time only while waiting for the provider. The consumer can pause to
// deliver a visible chunk to Telegram while the provider continues streaming.
export async function openTimedChatStream(
    request: (signal: AbortSignal) => Promise<{ body: NodeJS.ReadableStream | null }>,
    timeoutMs: number,
    provider: string
): Promise<DeltaStream> {
    const controller = new AbortController();
    const timeoutError = new Error(`${provider} sent no generation progress for ${timeoutMs} ms`);
    const startTimer = () => setTimeout(() => controller.abort(timeoutError), timeoutMs).unref();
    let timer = startTimer();
    try {
        const response = await request(controller.signal);
        if (!response.body) throw new Error(`${provider} returned no response stream`);
        const stream = readChatCompletionStream(response.body, () => {
            if (!controller.signal.aborted) timer.refresh();
        });

        return (async function* (): DeltaStream {
            try {
                for await (const chunk of stream) {
                    clearTimeout(timer);
                    yield chunk;
                    if (chunk.done) return;
                    timer = startTimer();
                }
            } catch (error) {
                controller.signal.throwIfAborted();
                throw error;
            } finally {
                clearTimeout(timer);
            }
        })();
    } catch (error) {
        clearTimeout(timer);
        controller.signal.throwIfAborted();
        throw error;
    }
}

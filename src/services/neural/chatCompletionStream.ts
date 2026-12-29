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

type ChatCompletionFrame = {
    choices?: Array<{
        index?: number;
        delta?: {
            content?: string | null;
            reasoning?: string | null;
            reasoning_content?: string | null;
            tool_calls?: unknown[];
            function_call?: unknown;
        };
        finish_reason?: string | null;
    } | null> | null;
    detail?: unknown;
    error?: { message?: string } | string;
};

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
            if (run[0] === "`") {
                // Backslash escapes apply outside code spans, including across deltas.
                const escaped = !this.codeDelimiter && !this.backtickRun && this.backslashRun % 2 === 1;
                this.backtickRun += run.length - Number(escaped);
                this.backslashRun = 0;
            } else {
                this.endBacktickRun();
                this.backslashRun = run[0] === "\\" ? this.backslashRun + run.length : 0;
            }
        }
    }

    finish(): string {
        return this.thinking ? "" : this.pending;
    }

    push(content: string): string {
        this.pending += content;
        let visible = "";

        while (this.pending) {
            const tag = this.thinking ? "</think>" : "<think>";
            // Match in the original string so Unicode case mappings cannot shift the slice offsets.
            const index = this.pending.search(this.thinking ? /<\/think>/i : /<think>/i);
            if (index !== -1) {
                if (!this.thinking) {
                    const prefix = this.pending.slice(0, index);
                    visible += prefix;
                    this.trackCode(prefix);
                    this.endBacktickRun();
                    this.backslashRun = 0;
                    if (this.codeDelimiter) {
                        visible += this.pending.slice(index, index + tag.length);
                        this.pending = this.pending.slice(index + tag.length);
                        continue;
                    }
                }
                this.pending = this.pending.slice(index + tag.length);
                this.thinking = !this.thinking;
                continue;
            }

            let suffixLength = Math.min(this.pending.length, tag.length - 1);
            while (suffixLength > 0 && this.pending.slice(-suffixLength).toLowerCase() !== tag.slice(0, suffixLength)) {
                suffixLength--;
            }
            const end = this.pending.length - suffixLength;
            if (!this.thinking) {
                const text = this.pending.slice(0, end);
                visible += text;
                this.trackCode(text);
            }
            this.pending = this.pending.slice(end);
            break;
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

export async function* readChatCompletionStream(body: NodeJS.ReadableStream, onProgress?: () => void): DeltaStream {
    const answer = new VisibleAnswer();
    let finished = false;
    let unfinishedToolCall = false;

    for await (const event of readCompletionEvents(body)) {
        const data = event.trim();
        if (!data) continue;
        if (data === "[DONE]") {
            if (unfinishedToolCall) {
                yield { done: true, error: "LLM ended with a tool call instead of an answer" };
                return;
            }
            finished = true;
            break;
        }

        let frame: ChatCompletionFrame | null;
        try {
            frame = JSON.parse(data) as ChatCompletionFrame | null;
        } catch {
            yield { done: true, error: "Invalid LLM stream frame" };
            return;
        }
        if (
            !frame ||
            typeof frame !== "object" ||
            (frame.choices !== null && frame.choices !== undefined && !Array.isArray(frame.choices))
        ) {
            yield { done: true, error: "Invalid LLM stream frame" };
            return;
        }
        if (frame.error || frame.detail) {
            const message = typeof frame.error === "string" ? frame.error : (frame.error?.message ?? frame.detail);
            yield { done: true, error: message === MODEL_NOT_FOUND_ERROR ? MODEL_NOT_FOUND_ERROR : "LLM stream failed" };
            return;
        }

        const choice = frame.choices?.find(entry => entry !== null && (entry.index ?? 0) === 0);
        if (!choice) continue;

        const { delta, finish_reason } = choice;
        if (delta?.content || delta?.reasoning || delta?.reasoning_content || delta?.tool_calls?.length || delta?.function_call) {
            onProgress?.();
        }

        if (finish_reason === "tool_calls" || finish_reason === "function_call") unfinishedToolCall = true;

        const error = completionError(finish_reason);
        if (error) {
            yield { done: true, error };
            return;
        }

        const visible = typeof delta?.content === "string" ? answer.push(delta.content) : "";
        if (finish_reason === "stop") {
            const response = visible + answer.finish();
            yield response ? { response, done: true } : { done: true };
            return;
        }
        if (visible) yield { response: visible, done: false };
    }

    const trailingText = answer.finish();
    if (finished) {
        yield trailingText ? { response: trailingText, done: true } : { done: true };
    } else {
        yield { done: true, error: "LLM stream ended before completion" };
    }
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

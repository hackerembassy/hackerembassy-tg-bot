import { PassThrough, Readable } from "node:stream";

import { readChatCompletionStream } from "@services/neural/chatCompletionStream";

async function read(...frames: Array<string | object>) {
    const body = Readable.from(
        frames.flatMap(frame => {
            const payload = typeof frame === "string" ? frame : JSON.stringify(frame);
            // Exercise the line decoder across arbitrary transport boundaries.
            return ["data:", ` ${payload.slice(0, 9)}`, `${payload.slice(9)}\r\n\r\n`];
        })
    );
    const chunks = [];
    for await (const chunk of readChatCompletionStream(body)) chunks.push(chunk);
    return chunks;
}

describe("OpenAI-compatible chat completion streams", () => {
    test("reads vLLM frames through completion and emits only visible text", async () => {
        const chunks = await read(
            { choices: [{ delta: { role: "assistant", content: "" }, finish_reason: null }] },
            { choices: [{ delta: { reasoning: "private" } }] },
            { choices: [{ delta: { reasoning_content: "also private", content: "Visible" } }] },
            { choices: [] },
            { choices: [{ delta: { content: " answer" } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }] },
            { choices: [], usage: { completion_tokens: 3 } },
            "[DONE]"
        );

        expect(chunks).toEqual([{ response: "Visible", done: false }, { response: " answer", done: false }, { done: true }]);
    });

    test("hides inline thinking tags split across deltas", async () => {
        const frames = ["<th", "ink>private", " thoughts</thi", "nk>Answer"].map(content => ({
            choices: [{ delta: { content } }],
        }));
        await expect(read(...frames, "[DONE]")).resolves.toEqual([{ response: "Answer", done: false }, { done: true }]);
    });

    test("preserves literal think tags in Markdown code while filtering model reasoning", async () => {
        const text = ["<think>private</think>Use `", "<think>` in code.\n\n```xml\n", "<think>\n", "```\nDone."];
        const frames = text.map(content => ({ choices: [{ delta: { content } }] }));
        const result = await read(...frames, "[DONE]");
        expect(result.map(chunk => chunk.response).join("")).toBe("Use `<think>` in code.\n\n```xml\n<think>\n```\nDone.");
    });

    test("joins multiple data lines in one SSE event", async () => {
        const stream = Readable.from(["data: {\n", 'data: "choices":[{"delta":{"content":"Visible"}}]}\n\n', "data: [DONE]\n\n"]);
        const chunks = [];
        for await (const chunk of readChatCompletionStream(stream)) chunks.push(chunk);
        expect(chunks).toEqual([{ response: "Visible", done: false }, { done: true }]);
    });

    test("distinguishes an unfinished tool call from a gateway that returns an answer", async () => {
        const initial = { choices: [{ delta: { content: "I will check." } }] };
        const tool = { choices: [{ delta: { tool_calls: [{ index: 0 }] }, finish_reason: "tool_calls" }] };
        const answer = { choices: [{ delta: { content: " Here is the result." }, finish_reason: "stop" }] };

        await expect(read(initial, tool, "[DONE]")).resolves.toEqual([
            { response: "I will check.", done: false },
            { done: true, error: "LLM ended with a tool call instead of an answer" },
        ]);
        await expect(read(initial, tool, answer)).resolves.toEqual([
            { response: "I will check.", done: false },
            { response: " Here is the result.", done: true },
        ]);
    });

    test("uses original offsets when case folding would expand Unicode", async () => {
        const prefix = "İ".repeat(12);
        const frame = { choices: [{ delta: { content: `${prefix}<THINK>private</THINK>visible` } }] };
        await expect(read(frame, "[DONE]")).resolves.toEqual([{ response: prefix + "visible", done: false }, { done: true }]);
    });

    test.each([
        ["length", "LLM reached its output limit before finishing"],
        ["content_filter", "LLM response was stopped by a content filter"],
    ])("reports finish reason %s as an interrupted answer", async (finish_reason, error) => {
        const chunks = await read(
            { choices: [{ delta: { content: "Incomplete" } }] },
            { choices: [{ delta: {}, finish_reason }] },
            "[DONE]"
        );
        expect(chunks).toEqual([
            { response: "Incomplete", done: false },
            { done: true, error },
        ]);
    });

    test("finishes on stop even if the gateway leaves the connection open", async () => {
        const body = new PassThrough();
        const stream = readChatCompletionStream(body)[Symbol.asyncIterator]();
        try {
            body.write('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n');
            await expect(stream.next()).resolves.toEqual({
                done: false,
                value: { response: "Done", done: true },
            });
        } finally {
            await stream.return?.();
            body.destroy();
        }
    });

    test("accepts a finish reason before clean EOF and reports premature EOF", async () => {
        const answer = { choices: [{ delta: { content: "Visible" } }] };
        await expect(read(answer, { choices: [{ delta: {}, finish_reason: "stop" }] })).resolves.toEqual([
            { response: "Visible", done: false },
            { done: true },
        ]);
        await expect(read(answer)).resolves.toEqual([
            { response: "Visible", done: false },
            { done: true, error: "LLM stream ended before completion" },
        ]);
    });
});

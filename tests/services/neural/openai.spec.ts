import { PassThrough } from "node:stream";

import config from "config";
import fetch, { type Response } from "node-fetch";

import { OpenAI } from "@services/neural/openai";

jest.mock("node-fetch", () => ({
    __esModule: true,
    Headers: globalThis.Headers,
    default: jest.fn(),
}));

test("direct OpenAI streaming times out after response headers", async () => {
    jest.useFakeTimers();
    const body = new PassThrough();
    const mockFetch = jest.mocked(fetch);
    mockFetch.mockImplementation((_url, options) => {
        options?.signal?.addEventListener("abort", () => body.destroy(new Error("Mocked HTTP abort")));
        const response: Pick<Response, "ok" | "body"> = { ok: true, body };
        return Promise.resolve(response as Response);
    });
    const timeout = config.get<number>("neural.openai.timeout");
    try {
        const stream = await new OpenAI("test-key").askChatStream("prompt", "system");
        const next = stream[Symbol.asyncIterator]().next();
        const error = expect(next).rejects.toThrow(`OpenAI sent no generation progress for ${timeout} ms`);
        await jest.advanceTimersByTimeAsync(timeout);
        await error;
    } finally {
        body.destroy();
        mockFetch.mockReset();
        jest.useRealTimers();
    }
});

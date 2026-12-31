import { createServer, RequestListener } from "node:http";
import { setTimeout as wait } from "node:timers/promises";

import { DeltaStream, OpenWebUI } from "@services/neural/openwebui";

async function withGateway(
    handler: RequestListener,
    idleTimeoutMs: number,
    verify: (gateway: OpenWebUI) => Promise<void>
): Promise<void> {
    const server = createServer(handler);
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing gateway test port");
        const gateway = new OpenWebUI("test-key", idleTimeoutMs);
        gateway.base = `http://127.0.0.1:${address.port}`;
        await verify(gateway);
    } finally {
        await new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    }
}

async function collect(stream: DeltaStream) {
    const result = [];
    for await (const chunk of stream) result.push(chunk);
    return result;
}

describe("Open WebUI generation timeout", () => {
    beforeAll(() => jest.useRealTimers());

    test("allows generation past the idle window while reasoning tokens keep arriving", async () => {
        await withGateway(
            (_request, response) => {
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.flushHeaders();

                let tokens = 0;
                const interval = setInterval(() => {
                    tokens++;
                    if (tokens <= 4) {
                        response.write('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n');
                    } else {
                        response.write('data: {"choices":[{"delta":{"content":"Visible"},"finish_reason":"stop"}]}\n\n');
                        // Keep the connection open to verify that stop completes it.
                        clearInterval(interval);
                    }
                }, 70);
                response.on("close", () => clearInterval(interval));
            },
            250,
            async gateway => {
                await expect(collect(await gateway.generateOpenAiStream("prompt"))).resolves.toEqual([
                    { response: "Visible", done: true },
                ]);
            }
        );
    });

    test("keeps a healthy stream open while Telegram is slow to consume the next chunk", async () => {
        await withGateway(
            (_request, response) => {
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.write('data: {"choices":[{"delta":{"content":"First"}}]}\n\n');
                const interval = setInterval(() => {
                    response.write('data: {"choices":[{"delta":{"content":" more"}}]}\n\n');
                }, 25);
                const finish = setTimeout(() => {
                    clearInterval(interval);
                    response.end('data: {"choices":[{"delta":{"content":" finished"},"finish_reason":"stop"}]}\n\n');
                }, 450);
                response.on("close", () => {
                    clearInterval(interval);
                    clearTimeout(finish);
                });
            },
            250,
            async gateway => {
                const stream = await gateway.generateOpenAiStream("prompt");
                const chunks = [];
                for await (const chunk of stream) {
                    chunks.push(chunk);
                    if (chunks.length === 1) await wait(350);
                }
                expect(chunks.at(0)?.response).toBe("First");
                expect(chunks.at(-1)).toEqual({ response: " finished", done: true });
            }
        );
    });

    test("times out a stalled stream even when the gateway sends keepalive comments", async () => {
        await withGateway(
            (_request, response) => {
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.flushHeaders();
                const interval = setInterval(() => response.write(": heartbeat\n\n"), 25);
                response.on("close", () => clearInterval(interval));
            },
            120,
            async gateway => {
                await expect(collect(await gateway.generateOpenAiStream("prompt"))).rejects.toThrow(
                    "Open WebUI sent no generation progress for 120 ms"
                );
            }
        );
    });

    test("times out while waiting for response headers", async () => {
        await withGateway(
            () => {},
            100,
            async gateway => {
                await expect(gateway.generateOpenAiStream("prompt")).rejects.toThrow(
                    "Open WebUI sent no generation progress for 100 ms"
                );
            }
        );
    });
});

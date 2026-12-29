import { Transform } from "node:stream";

import config from "config";
import fetch from "node-fetch";
import split2 from "split2";

import { NeuralConfig } from "@config";

import type { ChatCompletionResponse } from "./openai";
import { completionError, DeltaStream, MODEL_NOT_FOUND_ERROR, openTimedChatStream, VisibleAnswer } from "./chatCompletionStream";

export { MODEL_NOT_FOUND_ERROR } from "./chatCompletionStream";
export type { DeltaObject, DeltaStream } from "./chatCompletionStream";

const neuralConfig = config.get<NeuralConfig>("neural");

type OllamaGenerateResponse = {
    model: string;
    created_at: string;
    response: string;
    done: boolean;
    done_reason: string;
    error?: string;
};

type OllamaModel = {
    id: string;
    name: string;
    object: string;
    created: number;
    owned_by: string;
};

type OllamaModelsResponse = {
    data: OllamaModel[];
};

interface TextContent {
    type: "text";
    text: string;
}

// Define a type for image content
interface ImageContent {
    type: "image_url";
    image_url: {
        url: string;
    };
}

// Define a type that captures both possibilities
type OpenAIContentItem = TextContent | ImageContent;

function wrapOllamaChunk() {
    return new Transform({
        readableObjectMode: true,
        writableObjectMode: true,
        transform(line: string, encoding, callback) {
            this.push(JSON.parse(line.trim()));
            callback();
        },
    });
}

export class OpenWebUI {
    public base: string;

    constructor(
        private readonly apiKey: string,
        private readonly idleTimeoutMs = neuralConfig.openwebui.idleTimeoutMs
    ) {
        this.base = neuralConfig.openwebui.base;
    }

    static readonly defaultModel = neuralConfig.openwebui.model;

    private async generateOllamaBase(
        prompt: string,
        model: string = OpenWebUI.defaultModel,
        systemPrompt?: string,
        stream: boolean = false
    ) {
        const raw = JSON.stringify({
            prompt,
            model: model,
            system: systemPrompt,
            stream,
        });
        const requestOptions = {
            method: "POST",
            headers: {
                ["Content-Type"]: "application/json",
                ["accept"]: "application/json",
                ["Authorization"]: this.apiKey.length > 0 ? `Bearer ${this.apiKey}` : "",
            },
            body: raw,
        };

        const response = await fetch(`${this.base}/ollama/api/generate`, requestOptions);

        if (!response.ok) throw new Error(`Ollama is not available: ${response.statusText}`);

        return response;
    }
    async generateOllama(prompt: string, model: string = OpenWebUI.defaultModel, systemPrompt?: string) {
        const response = await this.generateOllamaBase(prompt, model, systemPrompt);

        const body = (await response.json()) as OllamaGenerateResponse;

        if (body.error) throw new Error(`${body.error}`);

        return body.response;
    }

    async generateOllamaStream(prompt: string, model: string = OpenWebUI.defaultModel, systemPrompt?: string) {
        const response = await this.generateOllamaBase(prompt, model, systemPrompt, true);

        if (!response.body) throw new Error("Ollama: No stream body");

        return response.body.pipe(split2()).pipe(wrapOllamaChunk()) as DeltaStream;
    }

    private async generateOpenAiChatBase(
        prompt: string,
        image: string | undefined,
        model: string,
        stream: boolean,
        useTools: boolean,
        signal: AbortSignal
    ) {
        const headers = {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
        };

        const content: OpenAIContentItem[] = [{ type: "text", text: prompt }];

        if (image) {
            content.push({
                type: "image_url",
                image_url: {
                    url: `data:image/jpeg;base64,${image}`,
                },
            });
        }

        const data = {
            model,
            messages: [{ role: "user", content }],
            stream,
            tool_ids: useTools ? neuralConfig.openwebui.toolIds : undefined,
        };

        const response = await fetch(`${this.base}/api/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify(data),
            signal,
        });

        if (!response.ok) {
            const errorText = await response.text();
            if ([400, 404].includes(response.status) && errorText.includes(MODEL_NOT_FOUND_ERROR)) {
                throw new Error(MODEL_NOT_FOUND_ERROR);
            }
            throw new Error(`Open WebUI request failed (HTTP ${response.status})`);
        }

        return response;
    }

    generateOpenAiStream(prompt: string, image?: string, model: string = OpenWebUI.defaultModel, useTools = true) {
        return openTimedChatStream(
            signal => this.generateOpenAiChatBase(prompt, image, model, true, useTools, signal),
            this.idleTimeoutMs,
            "Open WebUI"
        );
    }

    async generateOpenAi(
        prompt: string,
        image: string | undefined,
        model: string = OpenWebUI.defaultModel,
        useTools = true
    ): Promise<string> {
        const signal = AbortSignal.timeout(this.idleTimeoutMs);
        try {
            const response = await this.generateOpenAiChatBase(prompt, image, model, false, useTools, signal);
            const body = (await response.json()) as ChatCompletionResponse;
            const choice = body.choices[0];
            const error = completionError(choice.finish_reason);
            if (error) throw new Error(error);
            const answer = new VisibleAnswer();
            return answer.push(choice.message.content ?? "") + answer.finish();
        } catch (error) {
            signal.throwIfAborted();
            throw error;
        }
    }

    async getModels() {
        const origin = new URL(this.base).origin;
        const response = await fetch(`${origin}/api/models`, {
            method: "GET",
            headers: {
                ["Content-Type"]: "application/json",
                ["accept"]: "application/json",
                ["Authorization"]: this.apiKey.length > 0 ? `Bearer ${this.apiKey}` : "",
            },
        });

        if (!response.ok) throw new Error(`Ollama is not available: ${response.statusText}`);

        const body = (await response.json()) as OllamaModelsResponse;

        return body.data.map(model => model.id);
    }
}

export const openwebui = new OpenWebUI(process.env["OLLAMAAPIKEY"] ?? "");

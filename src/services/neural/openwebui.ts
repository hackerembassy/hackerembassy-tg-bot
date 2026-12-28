import { Transform } from "node:stream";

import config from "config";
import fetch from "node-fetch";
import split2 from "split2";

import { NeuralConfig } from "@config";

import { ChatCompletionResponse } from "./openai";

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

// Transforms
const OPENAI_LINE_PREFIX = "data: ";
const OPEN_AI_DONE_MARK = "[DONE]";
const OPEN_AI_NOT_FOUND = '{"detail":"Model not found"}';

// Shared error messages
export const MODEL_NOT_FOUND_ERROR = "Model not found";

export type DeltaStream = AsyncIterable<DeltaObject>;

export type DeltaObject = {
    response?: string;
    scope?: string;
    done: boolean;
    error?: string;
};

//{"selected_model_id": "gemma3:4b-it-qat"}
export type SelectedModelResponse = {
    selected_model_id: string;
};

//{"detail":"'content'"}
export type OllamaErrorResponse = {
    detail: string;
};

export type ToolResultResponse = {
    sources: unknown[];
};

function wrapOpenAiChunk() {
    return new Transform({
        readableObjectMode: true,
        writableObjectMode: true,
        transform(line: string, encoding, callback) {
            line = line.trim();
            if (!line) return callback();

            if (line.startsWith(OPENAI_LINE_PREFIX)) {
                const trimmedLine = line.slice(OPENAI_LINE_PREFIX.length).trim();

                if (trimmedLine === OPEN_AI_DONE_MARK) {
                    this.push({ response: null, done: true });
                    return void this.push(null);
                }

                const parsedLine = JSON.parse(trimmedLine) as
                    ChatCompletionResponse | SelectedModelResponse | OllamaErrorResponse | ToolResultResponse;

                if ("selected_model_id" in parsedLine) return callback();
                if ("sources" in parsedLine) return callback();
                if ("detail" in parsedLine) {
                    this.push({ response: parsedLine.detail, done: true });
                    return void this.push(null);
                }

                const content = parsedLine.choices[0].delta?.content;
                const reasoningContent = parsedLine.choices[0].delta?.reasoning_content;

                if (!content && !reasoningContent) {
                    this.push({ response: null, done: true });
                    return void this.push(null);
                } else {
                    this.push({
                        response: content ?? reasoningContent,
                        done: false,
                        scope: reasoningContent === undefined ? undefined : "thinking",
                    });
                }
            } else if (line === OPEN_AI_NOT_FOUND) {
                this.push({ response: null, done: true, error: MODEL_NOT_FOUND_ERROR });
                return void this.push(null);
            }
            callback();
        },
    });
}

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

    constructor(private readonly apiKey: string) {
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
        useTools: boolean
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
        });

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`${this.base} is not available: ${response.statusText} - ${errorText}`);
        }

        return response;
    }

    async generateOpenAiStream(prompt: string, image?: string, model: string = OpenWebUI.defaultModel, useTools = true) {
        const response = await this.generateOpenAiChatBase(prompt, image, model, true, useTools);

        if (!response.body) {
            throw new Error("Streaming not supported: no response body.");
        }

        return response.body.pipe(split2()).pipe(wrapOpenAiChunk()) as DeltaStream;
    }

    async generateOpenAi(
        prompt: string,
        image?: string,
        model: string = OpenWebUI.defaultModel,
        useTools = true
    ): Promise<string> {
        const response = await this.generateOpenAiChatBase(prompt, image, model, false, useTools);
        const body = (await response.json()) as ChatCompletionResponse;

        return body.choices[0].message.content;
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

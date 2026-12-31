import config from "config";
import fetch, { Headers } from "node-fetch";

import { NeuralConfig } from "@config";
import { fetchWithTimeout } from "@utils/network";

import { openTimedChatStream, VisibleAnswer } from "./chatCompletionStream";

const neuralConfig = config.get<NeuralConfig>("neural");

type ApiErrorResponse = {
    error: {
        message: string;
        type: string;
    };
};

type ResponseChoice = {
    index: number;
    message: {
        role: string;
        content: string | null;
    };
    finish_reason: string;
    delta?: {
        role?: string;
        content?: string;
        reasoning_content?: string;
    };
};

export type ChatCompletionResponse = {
    id: string;
    object: string;
    created: number;
    model: string;
    choices: ResponseChoice[];
    usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
    };
};

// Direct client for the external OpenAI API
// TODO: Remove this class and route through Open Web UI
export class OpenAI {
    constructor(private readonly apiKey: string) {}

    private async requestChat(prompt: string, context: string, stream: boolean, signal?: AbortSignal) {
        if (!this.apiKey) throw new Error("OpenAI API key is not set");

        const myHeaders = new Headers();
        myHeaders.append("Content-Type", "application/json");
        myHeaders.append("Authorization", `Bearer ${this.apiKey}`);

        const raw = JSON.stringify({
            model: neuralConfig.openai.model,
            stream,
            messages: [
                {
                    role: "system",
                    content: context,
                },
                {
                    role: "user",
                    content: prompt,
                },
            ],
        });

        const requestOptions = {
            method: "POST",
            headers: myHeaders,
            body: raw,
            timeout: neuralConfig.openai.timeout,
        };

        const endpoint = "https://api.openai.com/v1/chat/completions";
        const response = signal
            ? await fetch(endpoint, { ...requestOptions, signal })
            : await fetchWithTimeout(endpoint, requestOptions);

        if (!response.ok) {
            if (response.status >= 500) throw new Error(`OpenAI is not avaiable: ${response.statusText}`);

            const errorBody = (await response.json()) as ApiErrorResponse;

            throw new Error(`${errorBody.error.type} ${errorBody.error.message}`);
        }

        return response;
    }

    async askChat(prompt: string, context: string) {
        const response = await this.requestChat(prompt, context, false);
        const body = (await response.json()) as ChatCompletionResponse;
        const answer = new VisibleAnswer();
        return answer.push(body.choices[0].message.content ?? "") + answer.finish();
    }

    askChatStream(prompt: string, context: string) {
        return openTimedChatStream(
            signal => this.requestChat(prompt, context, true, signal),
            neuralConfig.openai.timeout,
            "OpenAI"
        );
    }
}

export const openAI = new OpenAI(process.env["OPENAIAPIKEY"] ?? "");

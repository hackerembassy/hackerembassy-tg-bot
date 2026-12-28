import express from "express";
import { Message } from "node-telegram-bot-api";
import request from "supertest";

import { TEST_USERS } from "@data/seed";
import embassyService from "@services/embassy/embassy";
import EmbassyController from "@hackembot/controllers/embassy";
import tempRouter from "@hackemapi/bot/routers/temp";

import { createMockBot } from "../../mocks/bot";

describe("Voice messages in space:", () => {
    const mockBot = createMockBot();
    const app = express().use("/temp", tempRouter);

    test("are played from a temporary link without the bot token", async () => {
        jest.spyOn(mockBot, "fetchFileAsBase64").mockResolvedValue(Buffer.from("voice").toString("base64"));
        const msg = {
            message_id: 1,
            date: 0,
            chat: { id: TEST_USERS.accountant.userid, type: "private" },
            from: { id: TEST_USERS.accountant.userid, is_bot: false, first_name: "First Name" },
            voice: { file_id: "voice-id", file_unique_id: "voice", duration: 1, mime_type: "text/html" },
        } as Message;

        await EmbassyController.voiceInSpaceHandler(mockBot, msg);

        const [link] = (embassyService.playSound as jest.Mock).mock.calls[0] as [string];
        expect(link).not.toContain("TOKEN");

        const response = await request(app).get(new URL(link).pathname);

        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toBe("audio/ogg");
    });

    test("unknown temporary links are not found", async () => {
        expect((await request(app).get("/temp/unknown")).status).toBe(404);
    });
});

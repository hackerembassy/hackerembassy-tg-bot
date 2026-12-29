import config from "config";

import { BotConfig } from "@config";
import { TEST_USERS } from "@data/seed";
import EmbassyController from "@hackembot/controllers/embassy";

import embassyService from "@services/embassy/embassy";
import { openAI } from "@services/neural/openai";
import { openwebui } from "@services/neural/openwebui";

import { createMockBot, createMockMessage } from "../../mocks/bot";

describe("Bot Embassy commands:", () => {
    const mockBot = createMockBot();

    afterEach(() => jest.clearAllMocks());

    test("the fallback waits for a complete answer before posting its label and reply", async () => {
        const answer = Promise.withResolvers<string>();
        const completion = jest.spyOn(openAI, "askChat").mockReturnValue(answer.promise);
        const stream = jest.spyOn(openAI, "askChatStream").mockRejectedValue(new Error("Unexpected streaming request"));
        const send = jest.spyOn(mockBot, "sendMessageExt");
        const msg = createMockMessage("/unknown", TEST_USERS.admin).message!;

        const reply = EmbassyController.guessHandler(mockBot, msg, "unknown");
        try {
            expect(completion).toHaveBeenCalledWith("unknown", "embassy.neural.contexts.guess");
            expect(send).not.toHaveBeenCalled();

            answer.resolve("Final answer");
            await reply;

            expect(stream).not.toHaveBeenCalled();
            expect(send).toHaveBeenCalledTimes(1);
            expect(send).toHaveBeenCalledWith(msg.chat.id, "[ai generated] Final answer", msg);
            mockBot.popResults();
        } finally {
            answer.resolve("");
            await reply;
            completion.mockRestore();
            stream.mockRestore();
            send.mockRestore();
        }
    });

    test("/glados shows status, then streams only the visible answer", async () => {
        const chatId = config.get<BotConfig>("bot").chats.test;
        const request = jest.spyOn(openwebui, "generateOpenAiStream").mockImplementation(() =>
            Promise.resolve(
                (async function* () {
                    yield await Promise.resolve({ response: "private thinking", scope: "thinking", done: false });
                    yield { response: "Visible", done: false };
                    yield { response: " answer", done: false };
                    yield { done: true };
                })()
            )
        );
        const typing = jest.spyOn(mockBot, "sendChatAction").mockResolvedValue(true);

        try {
            await mockBot.processUpdate(createMockMessage("/glados Hello", TEST_USERS.admin, Date.now(), chatId));
            expect(request).toHaveBeenCalledWith("Hello", undefined, "glados");
            expect(mockBot.popResults()).toEqual(["embassy\\.neural\\.ask\\.progress", "Visible", "Visible answer"]);
        } finally {
            request.mockRestore();
            typing.mockRestore();
            mockBot.messageHistory.clearAll();
        }
    });

    test("/glados preserves visible text and posts an error separately after a stream fails", async () => {
        const chatId = config.get<BotConfig>("bot").chats.test;
        const request = jest.spyOn(openwebui, "generateOpenAiStream").mockImplementation(() =>
            Promise.resolve(
                (async function* () {
                    yield await Promise.resolve({ response: "Visible beginning", done: false });
                    yield { error: "Mocked upstream error", done: true };
                })()
            )
        );
        const typing = jest.spyOn(mockBot, "sendChatAction").mockResolvedValue(true);
        const send = jest.spyOn(mockBot, "sendMessageExt");
        const edit = jest.spyOn(mockBot, "editMessageTextExt");

        try {
            await mockBot.processUpdate(createMockMessage("/glados Hello", TEST_USERS.admin, Date.now(), chatId));
            expect(edit.mock.calls.map(([text]) => text)).toEqual(["Visible beginning"]);
            expect(send.mock.calls.map(([, text]) => text)).toEqual(["embassy.neural.ask.progress", "embassy.neural.ask.error"]);
            mockBot.popResults();
        } finally {
            request.mockRestore();
            typing.mockRestore();
            send.mockRestore();
            edit.mockRestore();
        }
    });

    test("a tenant whose device is detected inside can unlock the door", async () => {
        (embassyService.isAnyDeviceInside as jest.Mock).mockResolvedValueOnce(true);

        await mockBot.processUpdate(createMockMessage("/unlock", TEST_USERS.tenant));

        expect(mockBot.popResults()).toEqual(["embassy\\.unlock\\.success"]);
        expect(embassyService.unlockDoorFor).toHaveBeenCalledTimes(1);
    });

    test("a tenant whose device is not detected inside cannot unlock the door", async () => {
        (embassyService.isAnyDeviceInside as jest.Mock).mockResolvedValueOnce(false);

        await mockBot.processUpdate(createMockMessage("/unlock", TEST_USERS.tenant));

        expect(mockBot.popResults()).toEqual(["embassy\\.unlock\\.nomac"]);
        expect(embassyService.unlockDoorFor).not.toHaveBeenCalled();
    });

    test("a tenant remains blocked from member-only camera commands", async () => {
        await mockBot.processUpdate(createMockMessage("/allcams", TEST_USERS.tenant));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted"]);
        expect(embassyService.getAllCameras).not.toHaveBeenCalled();
    });

    test("/unlock remains available to members and requires the user's device to be detected inside", async () => {
        // Guests can't even attempt it.
        await mockBot.processUpdate(createMockMessage("/unlock", TEST_USERS.guest));

        // A member is still refused if their device isn't seen on the space network - this is the
        // guard that stops a member from unlocking the door remotely while away from the space.
        (embassyService.isAnyDeviceInside as jest.Mock).mockResolvedValueOnce(false);
        await mockBot.processUpdate(createMockMessage("/unlock", TEST_USERS.accountant));

        // Only once their device is detected inside does the door actually unlock.
        (embassyService.isAnyDeviceInside as jest.Mock).mockResolvedValueOnce(true);
        await mockBot.processUpdate(createMockMessage("/unlock", TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual([
            "general\\.errors\\.restricted",
            "embassy\\.unlock\\.nomac",
            "embassy\\.unlock\\.success",
        ]);
        expect(embassyService.unlockDoorFor).toHaveBeenCalledTimes(1);
    });

    test("camera and doorbell commands are restricted to members", async () => {
        await mockBot.processUpdate(createMockMessage("/allcams", TEST_USERS.guest));
        await mockBot.processUpdate(createMockMessage("/webcam", TEST_USERS.guest));
        await mockBot.processUpdate(createMockMessage("/doorbell", TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual([
            "general\\.errors\\.restricted",
            "general\\.errors\\.restricted",
            "general\\.errors\\.restricted",
        ]);
        expect(embassyService.getAllCameras).not.toHaveBeenCalled();
        expect(embassyService.getWebcamImage).not.toHaveBeenCalled();
        expect(embassyService.doorbell).not.toHaveBeenCalled();
    });

    test("/gaming down (device shutdown) is restricted to members", async () => {
        await mockBot.processUpdate(createMockMessage("/gaming down", TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted"]);
        expect(embassyService.shutdownDevice).not.toHaveBeenCalled();
    });

    test.each(["/text", "/say", "/html", "/gif", "/donationsummary"])("%s is not available to guests", async command => {
        await mockBot.processUpdate(createMockMessage(`${command} something`, TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted"]);
        expect(embassyService.tts).not.toHaveBeenCalled();
        expect(embassyService.ledMatrix).not.toHaveBeenCalled();
        expect(embassyService.showScreen).not.toHaveBeenCalled();
    });

    test("/text sets the LED matrix text or shows help", async () => {
        await mockBot.processUpdate(createMockMessage("/text", TEST_USERS.accountant));
        await mockBot.processUpdate(createMockMessage("/text Hello space", TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual(["embassy\\.text\\.help", "embassy\\.text\\.success"]);
    });

    test("/play is restricted to trusted members", async () => {
        await mockBot.processUpdate(createMockMessage("/play some-sound", TEST_USERS.guest));
        await mockBot.processUpdate(createMockMessage("/play some-sound", TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted", "embassy\\.play\\.success"]);
    });

    test("/say announces a message in space or shows help", async () => {
        await mockBot.processUpdate(createMockMessage("/say", TEST_USERS.accountant));
        await mockBot.processUpdate(createMockMessage("/say Hello space", TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual(["embassy\\.say\\.help", "embassy\\.say\\.success"]);
    });

    test("/stop is restricted to trusted members", async () => {
        await mockBot.processUpdate(createMockMessage("/stop", TEST_USERS.guest));
        await mockBot.processUpdate(createMockMessage("/stop", TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted", "embassy\\.stop\\.success"]);
    });
});

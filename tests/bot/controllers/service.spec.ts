import config from "config";
import { TelegramBot } from "node-telegram-bot-api";

import { BotConfig } from "@config";
import { TEST_USERS } from "@data/seed";
import ServiceController from "@hackembot/controllers/service";
import { openwebui } from "@services/neural/openwebui";

import { createMockBot, createMockMessage } from "../../mocks/bot";

const botConfig = config.get<BotConfig>("bot");
const TLDR_CHAT_ID = botConfig.chats.test; // in both PublicChats and NonTopicChats

describe("Bot Service commands:", () => {
    const mockBot = createMockBot();

    test("/setlanguage rejects unsupported input and offers a selector otherwise", async () => {
        await mockBot.processUpdate(createMockMessage("/setlanguage xx", TEST_USERS.guest));
        await mockBot.processUpdate(createMockMessage("/setlanguage", TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual(["service\\.setlanguage\\.notsupported", "service\\.setlanguage\\.select"]);
    });

    test("/token can be set, viewed, and removed by a trusted member", async () => {
        await mockBot.processUpdate(createMockMessage("/token set", TEST_USERS.accountant));
        await mockBot.processUpdate(createMockMessage("/token set", TEST_USERS.accountant));
        await mockBot.processUpdate(createMockMessage("/token remove", TEST_USERS.accountant));
        await mockBot.processUpdate(createMockMessage("/token remove", TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual([
            "service\\.token\\.set",
            "service\\.token\\.exists",
            "service\\.token\\.removed",
            "service\\.token\\.missing",
        ]);
    });

    test("/token is restricted for guests", async () => {
        await mockBot.processUpdate(createMockMessage("/token set", TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted"]);
    });

    test("/chatid reports the chat's id", async () => {
        await mockBot.processUpdate(createMockMessage("/chatid", TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual([`chatId: ${TEST_USERS.guest.userid}`]);
    });

    test("/tldr is not ready outside NonTopicChats", async () => {
        await mockBot.processUpdate(createMockMessage("/tldr today", TEST_USERS.admin));

        expect(mockBot.popResults()).toEqual(["service\\.tldr\\.notready"]);
    });

    test("/tldr shows help for a bare command and for a count over the limit", async () => {
        await mockBot.processUpdate(createMockMessage("/tldr", TEST_USERS.admin, Date.now(), TLDR_CHAT_ID));
        await mockBot.processUpdate(createMockMessage("/tldr 5000", TEST_USERS.admin, Date.now(), TLDR_CHAT_ID));

        expect(mockBot.popResults()).toEqual(["service\\.tldr\\.help", "service\\.tldr\\.help"]);
    });

    test("/tldr reports emptiness for time-window tokens when there is no history", async () => {
        const tokens = ["today", "yesterday", "day", "week", "2h", "30m", "2h30m"];

        for (const token of tokens) {
            await mockBot.processUpdate(createMockMessage(`/tldr ${token}`, TEST_USERS.admin, Date.now(), TLDR_CHAT_ID));
        }

        expect(mockBot.popResults()).toEqual(tokens.flatMap(() => ["service\\.tldr\\.collecting", "service\\.tldr\\.empty"]));
    });

    test("/tldr keeps its status visible during a long summary and hides thinking", async () => {
        const msg = createMockMessage("/tldr today", TEST_USERS.admin, Date.now(), TLDR_CHAT_ID).message!;
        const history = jest
            .spyOn(mockBot.messageHistory, "getInRange")
            .mockReturnValue([{ messageId: 10, datetime: Date.now(), text: "A discussion", from: "Alice" }]);
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const request = jest.spyOn(openwebui, "generateOpenAiStream").mockImplementation(() =>
            Promise.resolve(
                (async function* () {
                    yield await Promise.resolve({ response: "private thoughts", scope: "thinking", done: false });
                    started.resolve();
                    await finish.promise;
                    yield { response: "The summary", done: false };
                    yield { done: true };
                })()
            )
        );
        const typing = jest.spyOn(mockBot, "sendChatAction").mockResolvedValue(true);

        jest.useFakeTimers();
        const result = ServiceController.tldrHandler(mockBot, msg, "today");
        try {
            await started.promise;
            expect(mockBot.popResults()).toEqual(["service\\.tldr\\.collecting", "service\\.tldr\\.progress"]);
            await jest.advanceTimersByTimeAsync(75_000);
            expect(mockBot.popResults()).toEqual([]);
            finish.resolve();
            await result;
            expect(mockBot.popResults()).toEqual(["The summary"]);
            // Chat history must not reach a model with tools
            expect(request.mock.calls[0][3]).toBe(false);
        } finally {
            finish.resolve();
            await result;
            jest.useRealTimers();
            history.mockRestore();
            request.mockRestore();
            typing.mockRestore();
        }
    });

    test("/tldr replaces progress with a failure status if the request fails", async () => {
        const msg = createMockMessage("/tldr today", TEST_USERS.admin, Date.now(), TLDR_CHAT_ID).message!;
        const history = jest
            .spyOn(mockBot.messageHistory, "getInRange")
            .mockReturnValue([{ messageId: 10, datetime: Date.now(), text: "A discussion", from: "Alice" }]);
        const request = jest.spyOn(openwebui, "generateOpenAiStream").mockRejectedValue(new Error("unavailable"));

        try {
            await ServiceController.tldrHandler(mockBot, msg, "today");
            expect(mockBot.popResults()).toEqual([
                "service\\.tldr\\.collecting",
                "service\\.tldr\\.progress",
                "service\\.tldr\\.failed",
            ]);
        } finally {
            history.mockRestore();
            request.mockRestore();
        }
    });

    test.each(["1", "week"])("/tldr %s reads only the invoking topic and routes the result there", async token => {
        const chatId = botConfig.chats.offtopic;
        const updateFor = (text: string, topic: number | undefined, id: number) => {
            const update = createMockMessage(text, TEST_USERS.admin, Date.now(), chatId);
            const msg = update.message!;
            msg.chat = { type: "supergroup", id: chatId, title: "Forum", is_forum: true };
            msg.message_id = id;
            if (topic !== undefined) {
                msg.is_topic_message = true;
                msg.message_thread_id = topic;
            }
            return update;
        };
        const send = jest.spyOn(mockBot, "sendMessage");
        const request = jest.spyOn(openwebui, "generateOpenAiStream").mockImplementation(() =>
            Promise.resolve(
                (async function* () {
                    yield await Promise.resolve({ response: "Topic summary", done: false });
                    yield { done: true };
                })()
            )
        );

        try {
            mockBot.messageHistory.push(chatId, { messageId: 100, text: "Legacy text" });
            await mockBot.processUpdate(updateFor("Target topic", 101, 102));
            await mockBot.processUpdate(updateFor("Sibling topic", 103, 104));
            await mockBot.processUpdate(updateFor("General topic", undefined, 105));
            for (const entry of mockBot.messageHistory.getAll(chatId)) entry.datetime -= 1000;
            await mockBot.processUpdate(updateFor(`/tldr ${token}`, 101, 106));

            const prompt = request.mock.calls[0][0];
            expect(prompt).toContain("Target topic");
            for (const excluded of ["Legacy text", "Sibling topic", "General topic"]) expect(prompt).not.toContain(excluded);
            expect(send.mock.calls[0][2]).toEqual(expect.objectContaining({ message_thread_id: 101 }));
            expect(mockBot.popResults()).toEqual(["service\\.tldr\\.collecting", "service\\.tldr\\.progress", "Topic summary"]);

            request.mockClear();
            await mockBot.processUpdate(updateFor("/tldr 1", undefined, 107));
            expect(request.mock.calls[0][0]).toContain("General topic");
            expect(request.mock.calls[0][0]).not.toContain("Sibling topic");
            expect(mockBot.popResults()).toEqual(["service\\.tldr\\.collecting", "service\\.tldr\\.progress", "Topic summary"]);
        } finally {
            request.mockRestore();
            send.mockRestore();
            mockBot.messageHistory.clearAll();
            mockBot.popResults();
        }
    });

    test("upgrades the single status message to a rich summary and falls back to inline text on rejection", async () => {
        const msg = createMockMessage("/tldr today", TEST_USERS.admin, Date.now(), TLDR_CHAT_ID).message!;
        const text = `${"First paragraph. ".repeat(170)}\n\n${"Second paragraph. ".repeat(170)}`;
        const progress = { ...msg, message_id: 55 };
        const rich = jest.spyOn(mockBot.http, "request").mockResolvedValueOnce(progress);
        const send = jest.spyOn(mockBot, "sendMessage");

        try {
            await expect(mockBot.sendSummary(msg.chat.id, text, msg, progress)).resolves.toBe(progress);
            expect(rich).toHaveBeenCalledWith("editMessageText", {
                form: { chat_id: TLDR_CHAT_ID, message_id: 55, rich_message: JSON.stringify({ markdown: text }) },
            });
            expect(mockBot.popResults()).toEqual([]);

            rich.mockRejectedValueOnce(new TelegramBot.errors.TelegramError("Unsupported rich content", { status: 400 }));
            await mockBot.sendSummary(msg.chat.id, text, msg, progress);
            const parts = mockBot.popResults();
            expect(parts).toHaveLength(2);
            expect(parts[0]).toContain("First paragraph");
            expect(parts[1]).toContain("Second paragraph");
            expect(send).toHaveBeenCalledTimes(1);
        } finally {
            rich.mockRestore();
            send.mockRestore();
        }
    });

    test("preserves the first summary part and posts a notice when a later send fails", async () => {
        const msg = createMockMessage("/tldr 1", TEST_USERS.admin, Date.now(), TLDR_CHAT_ID).message!;
        const progress = { ...msg, message_id: 55 };
        const rich = jest
            .spyOn(mockBot.http, "request")
            .mockResolvedValueOnce(progress)
            .mockRejectedValueOnce(new Error("Mocked failure sending the second part"));
        const edit = jest.spyOn(mockBot, "editMessageTextExt");
        try {
            await expect(mockBot.sendSummary(msg.chat.id, "x".repeat(32_769), msg, progress)).resolves.toBe(progress);
            expect(rich.mock.calls.map(([method]) => method)).toEqual(["editMessageText", "sendRichMessage"]);
            expect(edit).not.toHaveBeenCalled();
            expect(mockBot.popResults()).toEqual(["service\\.tldr\\.partialDelivery"]);
        } finally {
            rich.mockRestore();
            edit.mockRestore();
        }
    });

    test("a scheduled forum digest uses General and excludes sibling topics and legacy entries", async () => {
        const chatId = botConfig.chats.main;
        const history = jest.spyOn(mockBot.messageHistory, "getInRange").mockReturnValue([
            { messageId: 1, topicId: 1, from: "Alice", text: "General message", datetime: 1 },
            { messageId: 2, topicId: 50, text: "Sibling message", datetime: 2 },
            { messageId: 3, text: "Unknown topic", datetime: 3 },
        ]);
        const chat = jest.spyOn(mockBot, "getChat").mockResolvedValue({
            id: chatId,
            type: "supergroup",
            title: "Forum",
            is_forum: true,
            accent_color_id: 0,
            max_reaction_count: 0,
            accepted_gift_types: {
                unlimited_gifts: false,
                limited_gifts: false,
                unique_gifts: false,
                premium_subscription: false,
                gifts_from_channels: false,
            },
        });
        const request = jest.spyOn(openwebui, "generateOpenAi").mockResolvedValue("General digest");
        const rich = jest.spyOn(mockBot.http, "request").mockResolvedValue({ message_id: 20 });
        try {
            await ServiceController.sendDailyDigestHandler(mockBot, null, chatId);
            expect(request).toHaveBeenCalledWith("Alice: General message\n", undefined, botConfig.history.digestModel, false);
            expect(mockBot.popResults()[0]).toContain("General digest");

            const longDigest = "x".repeat(4097);
            request.mockResolvedValueOnce(longDigest);
            await ServiceController.sendDailyDigestHandler(mockBot, null, chatId);
            expect(rich).toHaveBeenCalledWith("sendRichMessage", {
                form: {
                    chat_id: chatId,
                    rich_message: JSON.stringify({ markdown: `service.digest.header\n\n${longDigest}` }),
                    reply_parameters: undefined,
                },
            });
        } finally {
            rich.mockRestore();
            history.mockRestore();
            chat.mockRestore();
            request.mockRestore();
        }
    });

    test("/digest is restricted for guests", async () => {
        await mockBot.processUpdate(createMockMessage("/digest", TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted"]);
    });

    test("/digest is not ready outside NonTopicChats", async () => {
        await mockBot.processUpdate(createMockMessage("/digest", TEST_USERS.accountant, Date.now(), botConfig.chats.offtopic));

        expect(mockBot.popResults()).toEqual(["service\\.tldr\\.notready"]);
    });

    test("/digest run by a trusted member reports emptiness for its own chat's history", async () => {
        await mockBot.processUpdate(createMockMessage("/digest", TEST_USERS.accountant, Date.now(), TLDR_CHAT_ID));

        expect(mockBot.popResults()).toEqual(["service\\.tldr\\.empty"]);
    });

    test("/digest run from cron (msg = null) stays silent when main chat has no history for yesterday", async () => {
        await ServiceController.sendDailyDigestHandler(mockBot, null);

        expect(mockBot.popResults()).toEqual([]);
    });
});

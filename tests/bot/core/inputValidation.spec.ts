import { ChatFullInfo, Message } from "node-telegram-bot-api";

import fundsRepository from "@data/repositories/funds";
import usersRepository from "@data/repositories/users";
import { TEST_USERS } from "@data/seed";
import { userService } from "@services/domain/user";

import { createMockBot, createMockCallbackQuery, createMockMessage } from "../../mocks/bot";

describe("Command input validation:", () => {
    const mockBot = createMockBot();

    afterEach(() => jest.clearAllMocks());

    test.each([
        "open",
        "o",
        "close",
        "die",
        "unlock",
        "restrict__someone",
        "status__-forward",
        "costs__5000__AMD__from__guest",
        "token__remove",
    ])("/start %s only opens the start panel", async payload => {
        await mockBot.processUpdate(createMockMessage("/start", TEST_USERS.admin));
        const startPanel = mockBot.popResults();

        await mockBot.processUpdate(createMockMessage(`/start ${payload}`, TEST_USERS.admin));

        expect(mockBot.popResults()).toEqual(startPanel);
    });

    test("other commands work as deeplinks", async () => {
        await mockBot.processUpdate(createMockMessage("/location", TEST_USERS.guest));
        const direct = mockBot.popResults();

        await mockBot.processUpdate(createMockMessage("/start location", TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual(direct);
    });

    test("costs deeplink shows donations", async () => {
        fundsRepository.addFund({ name: "Аренда Январь 2023", target_value: 1000, target_currency: "USD", status: "open" });

        await mockBot.processUpdate(createMockMessage("/costs", TEST_USERS.accountant));
        const direct = mockBot.popResults();

        await mockBot.processUpdate(createMockMessage("/start costs", TEST_USERS.accountant));

        expect(direct[0]).not.toContain("funds\\.showcosts\\.fail");
        expect(mockBot.popResults()).toEqual(direct);
        fundsRepository.clearFunds();
    });

    test("modifiers need a space before them", async () => {
        await mockBot.processUpdate(createMockMessage("/start going__x-silent", TEST_USERS.guest));

        expect(userService.getPeopleGoing().map(state => state.note)).toContain("x-silent");
        mockBot.popResults();
    });

    test("deeplinks for other bots are ignored", async () => {
        await mockBot.processUpdate(createMockMessage("/start@otherbot location", TEST_USERS.guest));

        expect(mockBot.popResults()).toHaveLength(0);
    });

    test.each([
        { cmd: "updateroles", params: ["someone", "admin"] },
        { cmd: "open" },
        { cmd: "costs", params: ["5000", "AMD", "guest"] },
        { cmd: "out", params: "guest" },
        { cmd: "status", vId: 1 },
        { cmd: "inghost", params: ["1h", "guest"] },
        { cmd: "lang", params: ["", { vId: 1 }] },
        { cmd: "token", params: "remove" },
    ])("custom buttons cannot carry %j", async data => {
        const button = JSON.stringify([{ text: "Click", callback_data: data }]);

        await mockBot.processUpdate(createMockMessage(`/custom Hi\n${button}`, TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual([expect.stringContaining("Button command is not allowed")]);
    });

    test("custom buttons can pass params to harmless commands", async () => {
        const button = JSON.stringify([{ text: "Click", callback_data: { cmd: "printerstatus", params: "anette" } }]);

        await mockBot.processUpdate(createMockMessage(`/custom Hi\n${button}`, TEST_USERS.accountant));

        expect(mockBot.popResults()).toEqual(["Hi"]);
    });

    test("/copy keeps only allowed buttons", async () => {
        const copy = jest.spyOn(mockBot, "copyMessage").mockResolvedValue({ message_id: 2 });
        const allowed = { text: "Status", callback_data: JSON.stringify({ cmd: "status" }) };
        const link = { text: "Site", url: "https://hackem.cc" };
        const blocked = { text: "Click", callback_data: JSON.stringify({ cmd: "open" }) };
        const update = createMockMessage("/copy me", TEST_USERS.accountant);
        update.message!.reply_to_message = {
            ...update.message!,
            reply_markup: { inline_keyboard: [[allowed, blocked], [blocked], [link]] },
        };

        await mockBot.processUpdate(update);

        expect(copy.mock.calls[0][3]?.reply_markup).toEqual({ inline_keyboard: [[allowed], [link]] });
        copy.mockRestore();
        mockBot.popResults();
    });

    test("callbacks respect allowed chats", async () => {
        await mockBot.processUpdate(createMockCallbackQuery("hey", TEST_USERS.guest));

        expect(mockBot.popResults()).toHaveLength(0);
    });

    test("callbacks must match a message button", async () => {
        const update = createMockCallbackQuery("open", TEST_USERS.admin);
        update.callback_query!.data = JSON.stringify({ cmd: "close" });

        await mockBot.processUpdate(update);

        expect(mockBot.popResults()).toHaveLength(0);
    });

    test("image handlers only read image resources", async () => {
        await mockBot.processUpdate(createMockCallbackQuery("randomcat", TEST_USERS.guest, { params: "./config" }));
        await mockBot.processUpdate(createMockCallbackQuery("syrniki", TEST_USERS.admin, { params: "./package.json" }));

        expect(mockBot.popResults()).toHaveLength(0);
    });
});

describe("Embassy request names:", () => {
    const { default: realEmbassyService } =
        jest.requireActual<typeof import("@services/embassy/embassy")>("@services/embassy/embassy");

    test.each(["../space/unlock?", "..", "a/b", "name#", "-f"])("%s is rejected", async name => {
        await expect(Promise.resolve().then(() => realEmbassyService.pingDevice(name))).rejects.toThrow("Invalid name");
        await expect(Promise.resolve().then(() => realEmbassyService.getPrinterStatus(name))).rejects.toThrow("Invalid name");
    });
});

describe("Changing someone else's status:", () => {
    const mockBot = createMockBot();

    test.each(["/in", "/out"])("%s with a mention is not available to guests", async command => {
        const update = createMockMessage(`${command} First`, TEST_USERS.guest);
        const user = { id: TEST_USERS.accountant.userid, is_bot: false, first_name: "First Name" };
        update.message!.entities = [{ type: "text_mention", offset: command.length + 1, length: 5, user }];

        await mockBot.processUpdate(update);

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted"]);
    });
});

describe("Sensitive replies:", () => {
    const mockBot = createMockBot();

    test("an issued api key is not kept in message history", async () => {
        const push = jest.spyOn(mockBot.botMessageHistory, "push");

        await mockBot.processUpdate(createMockMessage("/token set", TEST_USERS.accountant));

        expect(push).toHaveBeenCalledWith(TEST_USERS.accountant.userid, { messageId: 1, text: "[hidden]" });
    });
});

describe("Member only actions:", () => {
    const mockBot = createMockBot();

    test.each(["members", "debtors"])("guests cannot tag %s", async topic => {
        await mockBot.processUpdate(createMockMessage(`/tag ${topic}`, TEST_USERS.guest));

        expect(mockBot.popResults()).toEqual(["general\\.errors\\.restricted"]);
    });

    test("guests cannot make a message live", async () => {
        const live = jest.spyOn(mockBot, "addLiveMessage");

        await mockBot.processUpdate(createMockMessage("/status -live", TEST_USERS.guest));

        expect(live).not.toHaveBeenCalled();
        live.mockRestore();
        mockBot.popResults();
    });

    // A fresh user per case, as the rate limiter drops quick repeat presses
    test.each([
        ["banned", 901, 0],
        ["restricted", 902, 1],
    ])("only users who are not banned pass verification: %s", async (role, userid, unlocks) => {
        const user = { ...TEST_USERS.guest, userid, username: `verify${userid}`, roles: role };
        usersRepository.addUser(userid, user.username, [role]);
        const getChat = jest.spyOn(mockBot, "getChat").mockResolvedValue({ id: userid, type: "private" } as ChatFullInfo);
        const unlock = jest.spyOn(mockBot, "unlockChatMember").mockResolvedValue(true);
        const data = JSON.stringify({ vId: userid, params: "en" });
        const update = createMockCallbackQuery("language", user);
        update.callback_query!.data = data;
        (update.callback_query!.message as Message).reply_markup = {
            inline_keyboard: [[{ text: "Button", callback_data: data }]],
        };

        await mockBot.processUpdate(update);
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(unlock.mock.calls.length > 0).toBe(unlocks === 1);
        getChat.mockRestore();
        unlock.mockRestore();
        mockBot.popResults();
    });
});

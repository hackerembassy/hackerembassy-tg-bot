import config from "config";

import { InlineKeyboardButton, Message } from "node-telegram-bot-api";

import { BotConfig } from "@config";

import { State, StateEx, User, UserStateEx } from "@data/models";
import { UserStateChangeType, UserStateType, AutoInsideMode } from "@data/types";

import { COSTS_PREFIX, fundsService } from "@services/domain/funds";

import { DefaultCurrency } from "@services/domain/funds/currency";
import embassyService, { EmbassyLinkMacUrl } from "@services/embassy/embassy";
import { createUserStatsDonut } from "@services/domain/funds/reports";
import * as ExportHelper from "@services/domain/funds/reports";
import { SpaceClimate } from "@services/embassy/hass";
import logger from "@services/common/logger";
import { getTodayEventsCached, HSEvent } from "@services/external/googleCalendar";
import { spaceService } from "@services/domain/space";
import SubscriptionsService from "@services/domain/subscriptions";
import { hasRole, userService } from "@services/domain/user";
import { openAI } from "@services/neural/openai";
import telemetry from "@services/common/telemetry";

import { sleep } from "@utils/common";
import { DURATION_STRING_REGEX, getMonthBoundaries, toDateObject, tryDurationStringToMs } from "@utils/date";
import { isEmoji } from "@utils/text";
import { getFilename } from "@utils/meta";
import { getImageFromPath } from "@utils/filesystem";

import {
    Accountants,
    Admins,
    AllowedChats,
    FeatureFlag,
    Members,
    PublicChats,
    Route,
    TrustedMembers,
    Unlockers,
    UserRoles,
} from "@hackembot/core/decorators";

import HackerEmbassyBot from "../core/classes/HackerEmbassyBot";
import { ButtonFlags, InlineButton, InlineLinkButton } from "../core/inlineButtons";
import t, { SupportedLanguage } from "../core/localization";
import { BotCustomEvent, BotController, BotMessageContextMode } from "../core/types";
import { REPLACE_MARKER } from "../core/constants";
import * as helpers from "../core/helpers";
import * as TextGenerators from "../text";
import { OptionalParam } from "../core/helpers";
import SubscriptionsController from "./subscriptions";

const botConfig = config.get<BotConfig>("bot");

export default class StatusController implements BotController {
    static isStatusError = false;

    @Route(["mac", "setmac", "mymac"], OptionalParam(/(\S*)(?: (.+))?/), match => [match[1], match[2]])
    static async macHandler(bot: HackerEmbassyBot, msg: Message, cmd: string, mac?: string) {
        const user = bot.context(msg).user;
        const userLink = helpers.userLink(user);

        let message = t("status.mac.fail");
        let inline_keyboard: InlineKeyboardButton[][] = [];

        if (!cmd || cmd === "help" || cmd === "status") {
            const usermacs = userService
                .getUserMacs(user)
                .map(ud => ud.mac)
                .join(",");
            message = t("status.mac.help", { usermacs: usermacs.length > 0 ? usermacs : "none" });
            inline_keyboard = [[InlineLinkButton(t("status.mac.buttons.detect"), EmbassyLinkMacUrl)]];
        } else if (cmd === "clear") {
            userService.removeUserMacs(user);
            message = t("status.mac.cleared", { username: userLink });
        } else if (cmd === "add" && mac) {
            const macToAdd = mac.trim().replaceAll("-", ":");
            const success = userService.addUserMac(user, macToAdd);

            if (success) {
                message = t("status.mac.set", { mac: macToAdd, username: userLink });
                inline_keyboard = [
                    [InlineButton(t("status.mac.buttons.autoinside"), "autoinside", { params: "enable", deeplink: "public" })],
                ];
            }
        } else if (cmd === "remove" && mac) {
            const macToRemove = mac.trim().replaceAll("-", ":");
            const success = userService.removeUserMac(user, macToRemove);

            if (success) message = t("status.mac.removed", { mac: macToRemove, username: userLink });
        }

        await bot.sendMessageExt(msg.chat.id, message, msg, {
            reply_markup: {
                inline_keyboard,
            },
        });
    }

    static getAutoInsideKeyboard(secret: boolean) {
        const inline_keyboard = [
            [InlineButton(t("status.autoinside.buttons.status"), "autoinside", { params: "status", deeplink: "public" })],
            [
                InlineButton(t("status.autoinside.buttons.enable"), "autoinside", { params: "enable", deeplink: "public" }),
                InlineButton(t("status.autoinside.buttons.disable"), "autoinside", { params: "disable", deeplink: "public" }),
            ],
            [InlineButton(t("status.autoinside.buttons.mac"), "mac", { deeplink: "public" })],
        ];

        if (secret) {
            inline_keyboard.splice(2, 0, [
                InlineButton(t("status.autoinside.buttons.ghost"), "autoinside", { params: "ghost", deeplink: "public" }),
            ]);
        }

        return inline_keyboard;
    }

    @Route(["autoinside"], OptionalParam(/(.*\S)/), match => [match[1]])
    @FeatureFlag("autoinside")
    static async autoinsideHandler(bot: HackerEmbassyBot, msg: Message, cmd: string) {
        const mode = bot.context(msg).mode;
        const user = bot.context(msg).user;
        const userLink = helpers.userLink(user);
        const userMacsString = userService
            .getUserMacs(user)
            .map(ud => ud.mac)
            .join(",");

        let message = t("status.autoinside.fail");
        let inline_keyboard: InlineKeyboardButton[][] = [];

        try {
            switch (cmd) {
                case "enable":
                case "ghost": {
                    if (userMacsString.length === 0) {
                        message = t("status.autoinside.nomac");
                    } else {
                        const mode = cmd === "ghost" ? AutoInsideMode.Ghost : AutoInsideMode.Enabled;
                        userService.setAutoinside(user, mode);
                        message = TextGenerators.getAutoinsideMessageStatus(mode, userMacsString, userLink);
                    }
                    break;
                }
                case "disable": {
                    userService.setAutoinside(user, AutoInsideMode.Disabled);
                    message = t("status.autoinside.removed", { username: userLink });
                    break;
                }
                case "status": {
                    message = TextGenerators.getAutoinsideMessageStatus(
                        user.autoinside as AutoInsideMode,
                        userMacsString,
                        userLink
                    );
                    break;
                }
                case "help":
                default: {
                    inline_keyboard = StatusController.getAutoInsideKeyboard(mode.secret);

                    message = t("status.autoinside.help", { timeout: botConfig.timeouts.out / 60000 });
                    break;
                }
            }
        } catch (error) {
            logger.error(error);
        }

        return await bot.sendMessageExt(msg.chat.id, message, msg, {
            reply_markup: {
                inline_keyboard,
            },
        });
    }

    static getStatusMessage(
        state: StateEx,
        mode: BotMessageContextMode,
        short: boolean,
        todayEvents: Nullable<HSEvent[]> = null,
        climateInfo: Nullable<SpaceClimate> = null,
        withSecretData: boolean = false
    ) {
        const inside = userService.getPeopleInside(mode.secret);
        const going = userService.getPeopleGoing();

        let statusMessage = TextGenerators.getStatusMessage(state, inside, going, todayEvents, climateInfo, {
            short,
            withSecrets: withSecretData,
            isApi: false,
        });

        if (StatusController.isStatusError)
            statusMessage = short ? `📵 ${statusMessage}` : t("status.status.noconnection", { statusMessage });

        return statusMessage;
    }

    private static async queryClimate() {
        try {
            const clientResponse = await embassyService.getSpaceClimate();
            return clientResponse;
        } catch (error) {
            logger.error(error);
            return null;
        }
    }

    static getStatusInlineKeyboard(state: State, short: boolean) {
        const checkInControls: InlineKeyboardButton[] = state.open
            ? [InlineButton(t("status.buttons.in"), "in"), InlineButton(t("status.buttons.out"), "out")]
            : [];

        const goingControls: InlineKeyboardButton[] = [
            InlineButton(t("status.buttons.going"), "going"),
            InlineButton(t("status.buttons.notgoing"), "notgoing"),
        ];

        const bottomControls: InlineKeyboardButton[] = short
            ? [InlineButton(t("status.buttons.refresh"), "status", { flags: ButtonFlags.Editing, params: short })]
            : [
                  InlineButton(t("status.buttons.refresh"), "status", { flags: ButtonFlags.Editing, params: short }),
                  InlineButton(t("general.buttons.menu"), "startpanel", { flags: ButtonFlags.Editing, deeplink: "public" }),
              ];

        return [checkInControls, goingControls, bottomControls].filter(group => group.length > 0);
    }

    static async liveStatusHandler(
        bot: HackerEmbassyBot,
        resultMessage: Message,
        short: boolean,
        mode: BotMessageContextMode,
        language: SupportedLanguage
    ) {
        await sleep(1000); // Delay to prevent sending too many requests at once
        const state = spaceService.getState();

        const climateInfo: Nullable<SpaceClimate> = botConfig.features.embassy ? await StatusController.queryClimate() : null;
        const todayEvents = botConfig.features.calendar ? await getTodayEventsCached() : null;

        bot.context(resultMessage).language = language;

        const statusMessage = StatusController.getStatusMessage(
            state,
            mode,
            short,
            todayEvents,
            climateInfo,
            resultMessage.chat.id === botConfig.chats.horny
        );
        const inline_keyboard = StatusController.getStatusInlineKeyboard(state, short);

        try {
            await bot.editMessageTextExt(statusMessage, resultMessage, {
                chat_id: resultMessage.chat.id,
                message_id: resultMessage.message_id,
                reply_markup: {
                    inline_keyboard: mode.static ? [] : inline_keyboard,
                },
            });
        } catch {
            /* Message was not modified */
        }
    }

    @Route(["livestatus", "live"])
    @UserRoles(Members)
    static async liveStatusShortcutHandler(bot: HackerEmbassyBot, msg: Message) {
        const mode = bot.context(msg).mode;
        mode.live = true;
        mode.pin = true;

        await StatusController.statusHandler(bot, msg, true);
    }

    @Route(["status", "s"], OptionalParam(/(short)/), match => [match[1] === "short"])
    @Route(["shortstatus", "statusshort", "shs"], null, () => [true])
    static async statusHandler(bot: HackerEmbassyBot, msg: Message, short: boolean = false) {
        const context = bot.context(msg);
        if (!context.isEditing) void bot.sendChatAction(msg.chat.id, "typing", msg);
        const mode = context.mode;
        const language = context.language;

        const state = spaceService.getState();
        const todayEvents = botConfig.features.calendar ? await getTodayEventsCached() : null;

        const statusMessage = StatusController.getStatusMessage(state, mode, short, todayEvents);
        const inline_keyboard = StatusController.getStatusInlineKeyboard(state, short);

        const resultMessage = (await bot.sendOrEditMessage(
            msg.chat.id,
            statusMessage,
            msg,
            {
                reply_markup: {
                    inline_keyboard,
                },
            },
            msg.message_id
        )) as Message;

        if (botConfig.features.embassy) {
            const climateInfo: Nullable<SpaceClimate> = await StatusController.queryClimate();

            if (climateInfo) {
                const statusWithClient = statusMessage.replace(
                    REPLACE_MARKER,
                    TextGenerators.getClimateMessage(climateInfo, {
                        withSecrets: msg.chat.id === botConfig.chats.horny,
                    })
                );
                void bot.editMessageTextExt(statusWithClient, resultMessage, {
                    chat_id: msg.chat.id,
                    message_id: resultMessage.message_id,
                    reply_markup: {
                        inline_keyboard,
                    },
                });
            }
        }

        if (mode.live) {
            bot.addLiveMessage(
                resultMessage,
                BotCustomEvent.statusLive,
                () => void StatusController.liveStatusHandler(bot, resultMessage, short, mode, language),
                {
                    functionName: StatusController.liveStatusHandler.name,
                    module: getFilename(import.meta.url),
                    params: [resultMessage, short, mode, language],
                }
            );
        }
    }

    @Route(["shouldigo", "shouldvisit", "shouldgo", "should"])
    @FeatureFlag("ai")
    @AllowedChats(PublicChats)
    static async shouldIGoHandler(bot: HackerEmbassyBot, msg: Message) {
        try {
            const state = spaceService.getState();
            const inside = userService.getPeopleInside();
            const going = userService.getPeopleGoing();

            const user = bot.context(msg).user;

            const prompt = t("status.shouldigo.prompt", {
                state: state.open || user.roles?.includes("member") ? t("status.status.opened") : t("status.status.closed"),
                going: going.length > 0 ? going.map(u => u.user.username).join(", ") : 0,
                inside: inside.length > 0 ? inside.map(u => u.user.username).join(", ") : 0,
            });

            await bot.sendLlmReply(
                msg,
                () => openAI.askChatStream(prompt, t("status.shouldigo.context")),
                error => {
                    logger.error(error);
                    return t("status.shouldigo.fail");
                }
            );
        } catch (error) {
            logger.error(error);
            await bot.sendMessageExt(msg.chat.id, t("status.shouldigo.fail"), msg);
        }
    }

    @Route(["open", "o"])
    @UserRoles(Members)
    static async openHandler(bot: HackerEmbassyBot, msg: Message) {
        const opener = bot.context(msg).user;

        spaceService.openSpace(opener, false);
        bot.customEmitter.emit(BotCustomEvent.statusLive);

        const inline_keyboard = [
            [InlineButton(t("status.buttons.in"), "in"), InlineButton(t("status.buttons.reclose"), "close", { style: "danger" })],
            [InlineButton(t("status.buttons.whoelse"), "status", { deeplink: "public" })],
        ];
        const username = opener.username ? helpers.formatUsername(opener.username) : helpers.userLink(opener);

        await bot.sendMessageExt(msg.chat.id, t("status.open", { username }), msg, {
            reply_markup: {
                inline_keyboard,
            },
        });
    }

    static async openedNotificationHandler(bot: HackerEmbassyBot, state: StateEx) {
        try {
            const user = state.changer.username
                ? helpers.formatUsername(state.changer.username)
                : helpers.userLink(state.changer);

            await bot.sendMessageExt(botConfig.chats.alerts, t("status.open-alert", { user }), null);
            const openTopic = SubscriptionsService.getTopic("open");
            if (openTopic) {
                const subscriptions = SubscriptionsService.getSubscriptionsByTopic(openTopic);
                if (subscriptions.length > 0) {
                    await SubscriptionsController.broadcastToSubscribers(bot, subscriptions, "🔓 Space is open!");
                }
            }
        } catch (error) {
            logger.error(error);
        }
    }

    static async closedNotificationHandler(bot: HackerEmbassyBot, state: StateEx) {
        try {
            const user = state.changer.username
                ? helpers.formatUsername(state.changer.username)
                : helpers.userLink(state.changer);

            await bot.sendMessageExt(botConfig.chats.alerts, t("status.close-alert", { user }), null);
        } catch (error) {
            logger.error(error);
        }
    }

    @Route(["close", "c"])
    @UserRoles(Members)
    static async closeHandler(bot: HackerEmbassyBot, msg: Message) {
        const closer = bot.context(msg).user;

        spaceService.closeSpace(closer);
        userService.evictPeople();

        bot.customEmitter.emit(BotCustomEvent.statusLive);

        const inline_keyboard = [[InlineButton(t("status.buttons.reopen"), "open", { style: "danger" })]];
        const username = closer.username ? helpers.formatUsername(closer.username) : helpers.userLink(closer);

        await bot.sendMessageExt(
            msg.chat.id,
            t("status.close", {
                username,
            }),
            msg,
            {
                reply_markup: {
                    inline_keyboard,
                },
            }
        );
    }

    @Route(["evict", "outforceall"])
    @UserRoles(Members)
    static async evictHandler(bot: HackerEmbassyBot, msg: Message) {
        userService.evictPeople();
        bot.customEmitter.emit(BotCustomEvent.statusLive);

        await bot.sendMessageExt(msg.chat.id, t("status.evict"), msg);
    }

    @Route(["inforce", "inf", "goin"], new RegExp(String.raw`(\S+)(?: (?:for )?(${DURATION_STRING_REGEX.source}))?`), match => [
        match[2],
        match[1],
    ])
    @UserRoles(TrustedMembers)
    static inForceHandler(bot: HackerEmbassyBot, msg: Message, durationString?: string, username?: string) {
        void this.inHandler(bot, msg, false, durationString, username);
    }

    @Route(["inghost", "ghost"], OptionalParam(new RegExp(`(?:for )?(${DURATION_STRING_REGEX.source})`)), match => [match[1]])
    @UserRoles(TrustedMembers)
    static inGhostHandler(bot: HackerEmbassyBot, msg: Message, durationString?: string, username?: string) {
        void this.inHandler(bot, msg, true, durationString, username);
    }

    @Route(["in", "iaminside"], OptionalParam(new RegExp(`(?:for )?(${DURATION_STRING_REGEX.source})`)), match => [
        false,
        match[1],
    ])
    static inHandler(bot: HackerEmbassyBot, msg: Message, ghost: boolean = false, durationString?: string, username?: string) {
        const context = bot.context(msg);
        const sender = context.user;

        if (ghost && msg.chat.id !== botConfig.chats.key && msg.chat.id !== botConfig.chats.alerts && !context.isPrivate())
            return bot.sendMessageExt(msg.chat.id, "👻", msg);

        const eventDate = new Date();

        const mention = context.isButtonResponse ? undefined : helpers.getMentions(msg)[0];
        const force = username !== undefined || mention !== undefined;
        const identifier = mention?.id ?? username;
        const target = identifier ? userService.getUser(identifier) : sender;

        if (!target) return bot.sendMessageExt(msg.chat.id, t("general.errors.nouser"), msg);
        if (target.userid !== sender.userid && !hasRole(sender, "admin", "member", "trusted"))
            return bot.sendRestrictedMessage(msg);

        const previousState = userService.getUserState(target);
        const alreadyIn = ghost
            ? previousState?.status === UserStateType.InsideSecret
            : previousState?.status === UserStateType.Inside;

        if (alreadyIn) {
            return bot.sendMessageExt(msg.chat.id, t("status.in.alreadyin", { username: helpers.userLink(target) }), msg, {
                reply_markup: {
                    inline_keyboard: [
                        [
                            InlineButton(t("status.buttons.inandin"), "in", { display: "groups" }),
                            InlineButton(t("status.buttons.inandout"), "out", { display: "groups" }),
                        ],
                        [InlineButton(t("status.buttons.whoinside"), "status", { deeplink: "public" })],
                    ],
                },
            });
        }

        const inviterName = force ? helpers.effectiveName(sender) : undefined;
        const durationMs = durationString ? tryDurationStringToMs(durationString) : undefined;
        const until = durationMs ? new Date(eventDate.getTime() + durationMs) : undefined;
        const gotIn = userService.letIn(
            target,
            force ? UserStateChangeType.Force : UserStateChangeType.Manual,
            eventDate,
            until,
            ghost
        );

        if (gotIn) bot.customEmitter.emit(BotCustomEvent.statusLive);

        // TODO ADD FIRST_NAME
        const message = TextGenerators.getInMessage(target.username ?? "", gotIn, context.mode, inviterName, until);

        const inline_keyboard = gotIn
            ? [
                  [
                      InlineButton(t("status.buttons.inandin"), "in", { display: "groups" }),
                      InlineButton(t("status.buttons.inandout"), "out", { display: "groups" }),
                  ],
                  [InlineButton(t("status.buttons.whoinside"), "status", { deeplink: "public" })],
              ]
            : [
                  [
                      InlineButton(t("status.buttons.repeat"), "in"),
                      InlineButton(t("status.buttons.open"), "open", { style: "danger" }),
                  ],
              ];

        return bot.sendMessageExt(msg.chat.id, message, msg, {
            reply_markup: {
                inline_keyboard,
            },
        });
    }

    @Route(["outforce", "outf", "gohome"], /(\S+)/, match => [match[1]])
    @UserRoles(TrustedMembers)
    static outForceHandler(bot: HackerEmbassyBot, msg: Message, username?: string) {
        void this.outHandler(bot, msg, username);
    }

    @Route(["out", "iamleaving"])
    static async outHandler(bot: HackerEmbassyBot, msg: Message, username?: string) {
        const context = bot.context(msg);
        const sender = context.user;
        const eventDate = new Date();

        const mention = context.isButtonResponse ? undefined : helpers.getMentions(msg)[0];
        const force = username !== undefined || mention !== undefined;
        const identifier = mention?.id ?? username;
        const target = identifier ? userService.getUser(identifier) : sender;

        if (!target) return bot.sendMessageExt(msg.chat.id, t("general.errors.nouser"), msg);
        if (target.userid !== sender.userid && !hasRole(sender, "admin", "member", "trusted"))
            return bot.sendRestrictedMessage(msg);

        const previousState = userService.getUserState(target);
        const alreadyOut = previousState === undefined || previousState.status === UserStateType.Outside;

        if (alreadyOut) {
            return bot.sendMessageExt(msg.chat.id, t("status.out.alreadyout", { username: helpers.userLink(target) }), msg, {
                reply_markup: {
                    inline_keyboard: [
                        [
                            InlineButton(t("status.buttons.outandout"), "out", { display: "groups" }),
                            InlineButton(t("status.buttons.outandin"), "in", { display: "groups" }),
                        ],
                        [InlineButton(t("status.buttons.whoinside"), "status", { deeplink: "public" })],
                    ],
                },
            });
        }

        const gotOut = userService.letOut(target, force ? UserStateChangeType.Force : UserStateChangeType.Manual, eventDate);
        let message: string;

        if (gotOut) {
            message = t(force ? "status.outforce.gotout" : "status.out.gotout", {
                username: helpers.userLink(target),
                memberusername: force ? helpers.userLink(sender) : undefined,
            });
            bot.customEmitter.emit(BotCustomEvent.statusLive);
        } else {
            message = t(force ? "status.outforce.shouldnot" : "status.out.shouldnot");
        }

        const inline_keyboard = gotOut
            ? [
                  [
                      InlineButton(t("status.buttons.outandout"), "out", { display: "groups" }),
                      InlineButton(t("status.buttons.outandin"), "in", { display: "groups" }),
                  ],
                  [InlineButton(t("status.buttons.whoinside"), "status", { deeplink: "public" })],
              ]
            : [
                  [
                      InlineButton(t("status.buttons.repeat"), "out"),
                      InlineButton(t("status.buttons.open"), "open", { style: "danger" }),
                  ],
              ];

        const sentMessage = await bot.sendMessageExt(msg.chat.id, message, msg, {
            reply_markup: {
                inline_keyboard,
            },
        });

        if (!force && gotOut) {
            await StatusController.maybeSendFlipFlopGif(bot, msg, previousState, UserStateType.Inside);
        }

        return sentMessage;
    }

    @Route(["going", "coming", "cuming", "g"], OptionalParam(/(.*)/), match => [match[1]])
    static async goingHandler(bot: HackerEmbassyBot, msg: Message, note?: string) {
        const sender = bot.context(msg).user;

        userService.setGoingState(sender, true, note);
        bot.customEmitter.emit(BotCustomEvent.statusLive);

        let message = t("status.going", {
            username: helpers.userLink(sender),
            note,
        });

        if (!spaceService.getState().open && !hasRole(sender, ...Unlockers)) {
            message += "\n\n" + t("status.going-closed-warning");
        }

        const inline_keyboard = [
            [
                InlineButton(t("status.buttons.andgoing"), "going", { display: "groups" }),
                InlineButton(t("status.buttons.whoelse"), "status", { deeplink: "public" }),
            ],
        ];

        await bot.sendMessageExt(msg.chat.id, message, msg, {
            reply_markup: {
                inline_keyboard,
            },
        });
    }

    @Route(["notgoing", "notcoming", "notcuming", "ng"], OptionalParam(/(.*)/), match => [match[1]])
    static async notGoingHandler(bot: HackerEmbassyBot, msg: Message, note?: string) {
        const sender = bot.context(msg).user;
        const previousState = userService.getUserState(sender);

        userService.setGoingState(sender, false, note);
        bot.customEmitter.emit(BotCustomEvent.statusLive);

        const message = t("status.notgoing", {
            username: helpers.userLink(sender),
            note,
        });

        await bot.sendMessageExt(msg.chat.id, message, msg);
        await StatusController.maybeSendFlipFlopGif(bot, msg, previousState, UserStateType.Going);
    }

    @Route(["setemoji", "emoji", "myemoji"], OptionalParam(/(.*)/), match => [match[1]])
    @UserRoles(TrustedMembers)
    static async setemojiHandler(bot: HackerEmbassyBot, msg: Message, emoji: string) {
        const sender = bot.context(msg).user;
        const userLink = helpers.userLink(sender);

        let message: string;

        if (!emoji || emoji === "help") {
            message = t("status.emoji.help");
        } else if (emoji && isEmoji(emoji) && userService.setEmoji(sender, emoji)) {
            message = t("status.emoji.set", { emoji, username: userLink });
        } else if (emoji === "remove") {
            userService.setEmoji(sender, null);
            message = t("status.emoji.removed", { username: userLink });
        } else if (emoji === "status" && sender.emoji) {
            message = t("status.emoji.isset", {
                emoji: sender.emoji,
                username: userLink,
            });
        } else {
            message = t("status.emoji.isnotset", { username: userLink });
        }

        await bot.sendMessageExt(msg.chat.id, message, msg);
    }

    @Route(["detected"])
    @UserRoles(Admins)
    static async detectedDevicesHandler(bot: HackerEmbassyBot, msg: Message) {
        const detectedDevices = await embassyService.fetchMacsInside();
        const userdevices = userService.getDevicesWithUsers();

        const devicesWithOwners = detectedDevices.map(mac => {
            const user = userdevices.find(ud => ud.mac === mac)?.user;
            return user ? `${mac} - @${user.username ?? user.first_name}` : mac;
        });

        void bot.sendMessageExt(msg.chat.id, "#*Detected devices:#*\n" + devicesWithOwners.join("\n"), msg);
    }

    static async maybeSendFlipFlopGif(
        bot: HackerEmbassyBot,
        msg: Message,
        previousState: UserStateEx | undefined,
        expectedStatus: UserStateType
    ): Promise<void> {
        const FLIP_FLOP_WINDOW_MS = 10_000;
        const FLIP_FLOP_GIF_PATH = "./resources/images/animations/leaving.gif";

        if (!PublicChats.includes(msg.chat.id)) return;

        const isFlipFlop = previousState?.status === expectedStatus && Date.now() - previousState.date <= FLIP_FLOP_WINDOW_MS;

        if (!isFlipFlop) return;

        const gif = await getImageFromPath(FLIP_FLOP_GIF_PATH).catch(() => null);
        if (gif) await bot.sendAnimationExt(msg.chat.id, gif, msg);
    }

    static async autoinout(bot: HackerEmbassyBot, checkInside: boolean): Promise<void> {
        try {
            StatusController.isStatusError = false;

            // Request devices and users
            const macsInsideRequest = embassyService.fetchMacsInside();
            const devicesWithAutousers = userService.getDevicesWithAutousers();
            const insideUserStates = userService.getPeopleInside(true);

            // Select users to update
            const insideUserStatesMap = new Map(insideUserStates.map(u => [u.user_id, u]));
            const userStateFilteredDevices = checkInside
                ? devicesWithAutousers.filter(ud => !insideUserStatesMap.has(ud.user.userid))
                : devicesWithAutousers.filter(ud => insideUserStatesMap.get(ud.user.userid)?.type === UserStateChangeType.Auto);

            // Get unique users and macs
            const uniqueUsersMap = new Map<number, User>();
            for (const user of userStateFilteredDevices.map(ud => ud.user))
                if (!uniqueUsersMap.has(user.userid)) uniqueUsersMap.set(user.userid, user);

            const macUsersMap = new Map(userStateFilteredDevices.map(ud => [ud.mac, uniqueUsersMap.get(ud.user_id)]));

            // Filter users to update
            const usersToUpdateSet = new Set(checkInside ? [] : uniqueUsersMap.values());
            const detectedMacs = await macsInsideRequest;

            telemetry.detectedDevicesGauge.set(detectedMacs.length);

            for (const mac of detectedMacs) {
                const macUser = macUsersMap.get(mac);
                if (!macUser) continue;

                if (checkInside) usersToUpdateSet.add(macUser);
                else usersToUpdateSet.delete(macUser);
            }

            // Update user states
            for (const user of usersToUpdateSet.values()) {
                const success = checkInside
                    ? userService.letIn(
                          user,
                          UserStateChangeType.Auto,
                          new Date(),
                          undefined,
                          user.autoinside === AutoInsideMode.Ghost
                      )
                    : userService.letOut(user, UserStateChangeType.Auto);

                if (success) {
                    logger.info(`User ${user.username} automatically ${checkInside ? "got in" : "got out"}`);
                } else {
                    logger.info(`User ${user.username} could not be ${checkInside ? "let in" : "let out"}`);
                }
            }

            // Notify live status messages
            bot.customEmitter.emit(BotCustomEvent.statusLive);

            // Track people detected by autoinside
            telemetry.detectedUsersGauge.set(userService.getPeopleAutoInside().length);
        } catch (error) {
            StatusController.isStatusError = true;
            logger.error(error);
        }
    }

    static timedOutHandler(bot: HackerEmbassyBot) {
        const currentDate = new Date();
        const timedOutUsers = userService
            .getPeopleInside(true)
            .filter(us => us.until && us.until < currentDate.getTime())
            .map(us => us.user);

        for (const user of timedOutUsers) {
            userService.letOut(user, UserStateChangeType.TimedOut, currentDate);
        }

        if (timedOutUsers.length > 0) bot.customEmitter.emit(BotCustomEvent.statusLive);
    }

    @Route(["me"])
    static meHandler(bot: HackerEmbassyBot, msg: Message) {
        void this.profileHandler(bot, msg);
    }

    @Route(["profile"], /(\S+)/, match => [match[1]])
    @UserRoles(Accountants)
    static async profileHandler(bot: HackerEmbassyBot, msg: Message, username?: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        const sender = bot.context(msg).user;
        const target = username ? userService.getUser(username) : sender;

        if (!target) return bot.sendMessageExt(msg.chat.id, t("status.profile.notfound"), msg);

        const donations = fundsService.getDonationsOf(target.userid, true, true);
        const donationList = donations.length > 0 ? TextGenerators.generateFundDonationsList(donations) : "";
        const totalDonated = donations.length > 0 ? await fundsService.sumDonations(donations) : 0;
        const { days, hours, minutes } = userService.getUserTotalTime(target);

        const statsText = `${t("status.statsof", {
            username: helpers.userLink(target),
        })}: ${days}d, ${hours}h, ${minutes}m\n\n`;

        const message = `${statsText}${t("status.profile.donated", { donationList })}${t("status.profile.total", {
            total: totalDonated.toFixed(2),
            currency: DefaultCurrency,
        })}`;

        await bot.sendLongMessage(msg.chat.id, message, msg);

        if (donations.length > 0) {
            const filteredDonations = ExportHelper.prepareCostsForExport(donations, COSTS_PREFIX);
            const imageBuffer = await ExportHelper.exportDonationsToLineChart(filteredDonations, COSTS_PREFIX);

            if (imageBuffer.length > 0) await bot.sendPhotoExt(msg.chat.id, imageBuffer, msg, { noCache: true });
        }

        return;
    }

    @Route(["statsof"], /(\S+)/, match => [match[1]])
    @Route(["mystats"])
    static async statsOfHandler(bot: HackerEmbassyBot, msg: Message, username?: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        const sender = bot.context(msg).user;
        const target = username ? (userService.getUser(username) ?? sender) : sender;
        const { days, hours, minutes } = userService.getUserTotalTime(target);

        await bot.sendMessageExt(
            msg.chat.id,
            `${t("status.statsof", {
                username: helpers.userLink(target),
            })}: ${days}d, ${hours}h, ${minutes}m\n\n${t("status.stats.tryautoinside")}`,
            msg
        );
    }

    @Route(["month", "statsmonth", "monthstats"])
    @Route(["lastmonth", "statslastmonth", "lastmonthstats"], null, () => [new Date().getMonth() - 1])
    static async statsMonthHandler(bot: HackerEmbassyBot, msg: Message, month?: number) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        const currentDate = new Date();
        const resultDate = new Date();

        if (month !== undefined) {
            if (month > currentDate.getMonth()) {
                resultDate.setFullYear(currentDate.getFullYear() - 1);
            }
            resultDate.setMonth(month);
        }

        const { startMonthDate, endMonthDate } = getMonthBoundaries(resultDate);

        await StatusController.statsHandler(bot, msg, startMonthDate.toDateString(), endMonthDate.toDateString());
    }

    @Route(["stats"], OptionalParam(/(?:from (\S+) ?)?(?:to (\S+))?/), match => [match[1], match[2]])
    @Route(["statsall", "allstats"], null, () => [botConfig.launchDate])
    static async statsHandler(bot: HackerEmbassyBot, msg: Message, fromDateString?: string, toDateString?: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        if (!fromDateString && !toDateString) return bot.sendMessageExt(msg.chat.id, t("status.stats.help"), msg);

        const fromDate = new Date(fromDateString ?? botConfig.launchDate);
        const toDate = toDateString ? new Date(toDateString) : new Date();
        toDate.setHours(23, 59, 59, 999);

        if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()))
            return bot.sendMessageExt(msg.chat.id, t("status.stats.invaliddates"), msg);

        const userTimes = userService.getAllVisits(fromDate, toDate);
        const shouldMentionPeriod = Boolean(fromDateString || toDateString);
        const dateBoundaries = { from: toDateObject(fromDate), to: toDateObject(toDate) };

        if (userTimes.length === 0) return bot.sendMessageExt(msg.chat.id, t("status.stats.nousertimes"), msg);

        const statsTitle = t("status.stats.hoursinspace", dateBoundaries);
        const statsTexts = TextGenerators.getStatsTexts(userTimes, dateBoundaries, shouldMentionPeriod);

        try {
            const MAX_USERS_PER_DONUT = 110;
            if (userTimes.length < MAX_USERS_PER_DONUT) {
                await bot.sendPhotoExt(msg.chat.id, await createUserStatsDonut(userTimes, statsTitle), msg, { noCache: true });
            }
        } catch (error) {
            logger.error(error);
        }

        for (const statsText of statsTexts) {
            await bot.sendMessageExt(msg.chat.id, statsText, msg);
        }

        return;
    }
}

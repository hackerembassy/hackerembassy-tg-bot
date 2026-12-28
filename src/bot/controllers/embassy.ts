import config from "config";
import { Message } from "node-telegram-bot-api";
import fetch from "node-fetch";

import { BotApiConfig, BotConfig, EmbassyApiConfig, NeuralConfig } from "@config";
import broadcast, { BroadcastEvents } from "@services/common/broadcast";
import embassyService from "@services/embassy/embassy";
import { fundsService } from "@services/domain/funds";
import { getFundDonationsSummary } from "@services/domain/funds/reports";
import { AvailableConditioner, ConditionerActions, ConditionerMode } from "@services/embassy/hass";
import logger from "@services/common/logger";
import { userService, hasRole } from "@services/domain/user";
import { MODEL_NOT_FOUND_ERROR, openwebui } from "@services/neural/openwebui";
import { openAI } from "@services/neural/openai";

import { sleep } from "@utils/common";
import { getFilename } from "@utils/meta";
import { addTemporaryFile } from "@utils/filesystem";

import { fullScreenImagePage } from "@utils/html";
import {
    AllowedChats,
    CaptureInteger,
    FeatureFlag,
    Members,
    PublicChats,
    Route,
    TrustedMembers,
    Unlockers,
    UserRoles,
} from "@hackembot/core/decorators";

import HackerEmbassyBot from "../core/classes/HackerEmbassyBot";
import { ButtonFlags, InlineButton } from "../core/inlineButtons";
import t, { SupportedLanguage } from "../core/localization";
import { MessageStreamingError } from "../core/errors";
import { stripThinkingScope } from "../core/converters";
import { BotCustomEvent, BotController, BotMessageContextMode, MessageHistoryEntry } from "../core/types";
import * as helpers from "../core/helpers";
import * as TextGenerators from "../text";
import { effectiveName, extractPhotoId, OptionalParam } from "../core/helpers";

const embassyApiConfig = config.get<EmbassyApiConfig>("embassy-api");
const botConfig = config.get<BotConfig>("bot");
const apiConfig = config.get<BotApiConfig>("api");
const neuralConfig = config.get<NeuralConfig>("neural");

enum DeviceOperation {
    Help = "help",
    Status = "status",
    Up = "up",
    Down = "down",
}

export default class EmbassyController implements BotController {
    @Route(["unlock", "u"])
    @FeatureFlag("embassy")
    @UserRoles(Unlockers)
    static async unlockHandler(bot: HackerEmbassyBot, msg: Message) {
        const user = bot.context(msg).user;

        try {
            const userMacs = userService.getUserMacs(user);
            const hasMacInside = await embassyService.isAnyDeviceInside(userMacs);

            if (!hasMacInside)
                throw new Error(`User ${user.username} is not inside, but he/she tried to unlock the door`, {
                    cause: "mac",
                });

            await embassyService.unlockDoorFor(user);

            broadcast.emit(BroadcastEvents.SpaceUnlocked, user.username);

            return bot.sendMessageExt(msg.chat.id, t("embassy.unlock.success"), msg);
        } catch (error) {
            logger.error(error);

            return bot.sendMessageExt(
                msg.chat.id,
                (error as Error).cause === "mac" ? t("embassy.unlock.nomac") : t("embassy.common.fail"),
                msg
            );
        }
    }

    static async unlockedNotificationHandler(bot: HackerEmbassyBot, username: string) {
        try {
            await bot.sendMessageExt(
                botConfig.chats.alerts,
                t("embassy.unlock.success-alert", { user: helpers.formatUsername(username) }),
                null
            );
        } catch (error) {
            logger.error(error);
        }
    }

    @Route(["allcams", "cams", "allcums", "cums", "allc"])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static async allCamsHandler(bot: HackerEmbassyBot, msg: Message) {
        void bot.sendChatAction(msg.chat.id, "upload_photo", msg);

        try {
            const images = await embassyService.getAllCameras();

            if (images.length > 0) await bot.sendPhotos(msg.chat.id, images, msg);
            else throw new Error("No available images");
        } catch (error) {
            logger.error(error);

            await bot.sendMessageExt(msg.chat.id, t("embassy.webcam.failall"), msg);
        }
    }

    static async liveWebcamHandler(
        bot: HackerEmbassyBot,
        msg: Message,
        camName: string,
        mode: BotMessageContextMode,
        language: SupportedLanguage
    ) {
        await sleep(1000); // Delay to prevent sending too many requests at once. TODO rework

        try {
            const webcamImage = await embassyService.getWebcamImage(camName);

            const inline_keyboard = mode.static
                ? []
                : [
                      [
                          InlineButton(t("status.buttons.refresh", undefined, language), `webcam`, {
                              flags: ButtonFlags.Editing,
                              params: camName,
                          }),
                      ],
                  ];

            await bot.editPhoto(webcamImage, msg, {
                reply_markup: {
                    inline_keyboard,
                },
            });
        } catch {
            // Skip this update
        }
    }

    @Route(["downstairs", "webcam", "webcum", "cam", "cum", "firstfloor", "ff", "cam1a", "cum1a"], null, () => ["downstairs"])
    @Route(["upstairs", "webcam2", "webcum2", "cam2", "cum2", "secondfloor", "sf"], null, () => ["upstairs"])
    @Route(["upstairs2", "sf2"], null, () => ["upstairs_ptz"])
    @Route(["face", "facecam", "facecum", "facecontrol", "outdoors", "doorcam", "doorcum", "dc"], null, () => ["doorbell"])
    @Route(["kitchen", "kitchencam", "kitchencum", "fridge"], null, () => ["kitchen"])
    @Route(["meeting_room", "meeting", "meetcam", "meetcum"], null, () => ["meeting_room"])
    @Route(["balcony", "balcum", "balcam", "balcon"], null, () => ["balcony"])
    @Route(["gw", "precam", "precum", "gatecam", "gateway"], null, () => ["gateway"])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static async webcamHandler(bot: HackerEmbassyBot, msg: Message, camName: string) {
        void bot.sendChatAction(msg.chat.id, "upload_photo", msg);

        try {
            const context = bot.context(msg);
            const mode = context.mode;

            const webcamImage = await embassyService.getWebcamImage(camName);

            const inline_keyboard = [
                [
                    InlineButton(t("status.buttons.refresh"), "webcam", { flags: ButtonFlags.Editing, params: camName }),
                    InlineButton(t("status.buttons.save"), "removebuttons"),
                ],
            ];

            if (webcamImage.byteLength === 0) throw new Error("Empty webcam image");

            if (context.isEditing) {
                await bot.editPhoto(webcamImage, msg, {
                    reply_markup: {
                        inline_keyboard,
                    },
                });

                return;
            }

            const resultMessage = await bot.sendPhotoExt(msg.chat.id, webcamImage, msg, {
                noCache: true,
                reply_markup: {
                    inline_keyboard,
                },
            });

            if (mode.live) {
                bot.addLiveMessage(
                    resultMessage,
                    BotCustomEvent.camLive,
                    () => void EmbassyController.liveWebcamHandler(bot, resultMessage, camName, mode, context.language),
                    {
                        functionName: EmbassyController.liveWebcamHandler.name,
                        module: getFilename(import.meta.url),
                        params: [resultMessage, camName, mode, context.language],
                    }
                );
            }
        } catch (error) {
            logger.error(error);
            const camLocationName = t(`embassy.webcam.location.${camName}`);

            await bot.sendMessageExt(msg.chat.id, t("embassy.webcam.fail", { camLocationName }), msg);
        }
    }

    @Route(["printers"])
    @FeatureFlag("embassy")
    static async printersHandler(bot: HackerEmbassyBot, msg: Message) {
        const text = TextGenerators.getPrintersInfo();
        const inline_keyboard = [
            [InlineButton(t("embassy.printers.anettestatus"), "printerstatus", { params: "anette" })],
            [InlineButton(t("embassy.printers.shaytanstatus"), "printerstatus", { params: "shaytan" })],
            [InlineButton(t("embassy.printers.odastatus"), "printerstatus", { params: "oda" })],
            [InlineButton(t("general.buttons.menu"), "startpanel", { flags: ButtonFlags.Editing })],
        ];

        await bot.sendOrEditMessage(
            msg.chat.id,
            text,
            msg,
            {
                reply_markup: {
                    inline_keyboard,
                },
            },
            msg.message_id
        );
    }

    @Route(["climate", "temp"])
    @FeatureFlag("embassy")
    static async climateHandler(bot: HackerEmbassyBot, msg: Message) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            const climateInfo = await embassyService.getSpaceClimate();

            const message = t("embassy.climate.data", { climateInfo });
            const secret = msg.chat.id === botConfig.chats.horny ? t("embassy.climate.secretdata", { climateInfo }) : "";

            return bot.sendMessageExt(msg.chat.id, message + secret, msg);
        } catch (error) {
            logger.error(error);
            return bot.sendMessageExt(msg.chat.id, t("embassy.climate.nodata"), msg);
        }
    }

    @Route(["shaytan", "shaytanstatus"], null, () => ["shaytan"])
    @Route(["anette", "anettestatus", "anetta", "anettastatus"], null, () => ["anette"])
    @Route(["oda", "odastatus"], null, () => ["oda"])
    @Route(["printerstatus"], /(.*\S)/, match => [match[1]])
    @FeatureFlag("embassy")
    static async printerStatusHandler(bot: HackerEmbassyBot, msg: Message, printername: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            const { status, thumbnailBuffer, cam } = await embassyService.getPrinterStatus(printername);

            if (cam)
                await bot
                    .sendPhotoExt(msg.chat.id, Buffer.from(cam), msg, { noCache: true })
                    .catch(error => logger.error("Failed to send printer cam image", error));

            const caption = TextGenerators.getPrinterStatusText(status);
            const inline_keyboard = [
                [
                    InlineButton(t("embassy.printerstatus.update", { printername }), "printerstatus", {
                        flags: ButtonFlags.Editing,
                        params: printername,
                    }),
                ],
            ];

            return thumbnailBuffer
                ? bot.sendOrEditPhoto(msg.chat.id, Buffer.from(thumbnailBuffer), msg, {
                      caption: caption,
                      reply_markup: { inline_keyboard },
                      noCache: true,
                  })
                : bot.sendOrEditMessage(msg.chat.id, caption, msg, { reply_markup: { inline_keyboard } }, msg.message_id);
        } catch (error) {
            logger.error(error);
            return !bot.context(msg).isEditing && bot.sendMessageExt(msg.chat.id, t("embassy.printerstatus.fail"), msg);
        }
    }

    @Route(["doorbell", "db"])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static async doorbellHandler(bot: HackerEmbassyBot, msg: Message) {
        try {
            await embassyService.doorbell();

            await bot.sendMessageExt(msg.chat.id, t("embassy.doorbell.success"), msg);
        } catch (error) {
            logger.error(error);
            await bot.sendMessageExt(msg.chat.id, t("embassy.doorbell.fail"), msg);
        }
    }

    static async wakeHandler(bot: HackerEmbassyBot, msg: Message, deviceName: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            await embassyService.wakeDevice(deviceName);

            await bot.sendMessageExt(msg.chat.id, t("embassy.device.wake.success"), msg);
        } catch (error) {
            logger.error(error);

            await bot.sendMessageExt(msg.chat.id, t("embassy.device.wake.fail"), msg);
        }
    }

    @Route(["gayming", "gaming"], OptionalParam(/(status|help|up|down)/), match => ["gaming", match[1]])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static async deviceHandler(
        bot: HackerEmbassyBot,
        msg: Message,
        deviceName: string,
        operation: DeviceOperation = DeviceOperation.Help
    ) {
        try {
            const device = embassyApiConfig.devices[deviceName];

            if (!device) throw new Error("Unknown device");

            switch (operation) {
                case DeviceOperation.Up: {
                    return EmbassyController.wakeHandler(bot, msg, deviceName);
                }
                case DeviceOperation.Down: {
                    return EmbassyController.shutdownHandler(bot, msg, deviceName);
                }
                case DeviceOperation.Status: {
                    return EmbassyController.pingHandler(bot, msg, deviceName, false);
                }
                default: {
                    break;
                }
            }

            await bot.sendMessageExt(msg.chat.id, t("embassy.device.help", { deviceName }), msg);
        } catch (error) {
            logger.error(error);

            await bot.sendMessageExt(msg.chat.id, t("embassy.device.notfound"), msg);
        }
    }

    static async shutdownHandler(bot: HackerEmbassyBot, msg: Message, deviceName: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            await embassyService.shutdownDevice(deviceName);

            return bot.sendMessageExt(msg.chat.id, t("embassy.device.shutdown.success"), msg);
        } catch (error) {
            logger.error(error);

            return bot.sendMessageExt(msg.chat.id, t("embassy.device.shutdown.fail"), msg);
        }
    }

    @Route(["isalive", "alive", "probe"], /(\S+)/, match => [match[1]])
    @Route(["ping"], /(\S+)/, match => [match[1], true])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static async pingHandler(bot: HackerEmbassyBot, msg: Message, deviceName: string, raw: boolean = false) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            const body = await embassyService.pingDevice(deviceName);

            let message = t("embassy.device.alive.down");
            if (raw) message = body.output;
            else if (body.alive) message = t("embassy.device.alive.up", { time: body.time });

            await bot.sendMessageExt(msg.chat.id, message, msg);
        } catch (error) {
            logger.error(error);

            await bot.sendMessageExt(msg.chat.id, t("embassy.device.alive.fail"), msg);
        }
    }

    @Route(["hey"])
    @FeatureFlag("embassy")
    @AllowedChats(PublicChats)
    static async heyHandler(bot: HackerEmbassyBot, msg: Message) {
        const residents = userService.getUsersByRole("member");
        const residentsInside = userService
            .getPeopleInside()
            .filter(insider => residents.find(r => r.username === insider.user.username));

        const text =
            residentsInside.length > 0
                ? t("embassy.hey.text", {
                      residentsInside: residentsInside.reduce((acc, resident) => acc + `@${resident.user.username} `, ""),
                  })
                : t("embassy.hey.noresidents");
        await bot.sendMessageExt(msg.chat.id, text, msg);

        if (residentsInside.length > 0) {
            bot.context(msg).mode.silent = true;

            await EmbassyController.sayinspaceHandler(
                bot,
                msg,
                `Эй, резиденты, вас зовет ${effectiveName(bot.context(msg).user)}. Ответьте пожожда в чатике.`
            );
        }
    }

    @Route(["sayinspace", "say", "announce"], OptionalParam(/(.*)/ims), match => [match[1]])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async sayinspaceHandler(bot: HackerEmbassyBot, msg: Message, text: string) {
        void bot.sendChatAction(msg.chat.id, "upload_voice", msg);

        try {
            if (!text) return bot.sendMessageExt(msg.chat.id, t("embassy.say.help"), msg);
            const author = bot.context(msg).user;
            await embassyService.tts(`${author.username ?? author.first_name}: ${text}`);

            return bot.sendMessageExt(msg.chat.id, t("embassy.say.success"), msg);
        } catch (error) {
            logger.error(error);
            return bot.sendMessageExt(msg.chat.id, t("embassy.say.fail"), msg);
        }
    }

    @Route(["textinspace", "text"], OptionalParam(/(.*)/ims), match => [match[1]])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async textinspaceHandler(bot: HackerEmbassyBot, msg: Message, text?: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            if (!text || text.length === 0) return bot.sendMessageExt(msg.chat.id, t("embassy.text.help"), msg);

            await embassyService.ledMatrix(text);

            return bot.sendMessageExt(msg.chat.id, t("embassy.text.success"), msg);
        } catch (error) {
            logger.error(error);
            return bot.sendMessageExt(msg.chat.id, t("embassy.text.fail"), msg);
        }
    }

    @Route(["gifinspace", "gif"], OptionalParam(/(.*)/ims), match => [match[1]])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static gifinspaceHandler(bot: HackerEmbassyBot, msg: Message, gifUrl?: string) {
        if (!gifUrl || gifUrl.length === 0) return bot.sendMessageExt(msg.chat.id, t("embassy.gif.help"), msg);

        const gifHtml = gifUrl === "clear" || gifUrl === "remove" ? gifUrl : fullScreenImagePage(gifUrl);

        return EmbassyController.htmlinspaceHandler(bot, msg, gifHtml);
    }

    @Route(["htmlinspace", "html"], OptionalParam(/(.*)/ims), match => [match[1]])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static async htmlinspaceHandler(bot: HackerEmbassyBot, msg: Message, html?: string) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            if (!html || html.length === 0) return bot.sendMessageExt(msg.chat.id, t("embassy.html.help"), msg);

            switch (html) {
                case "clear":
                case "remove": {
                    await embassyService.clearScreen();
                    break;
                }
                default: {
                    await embassyService.showScreen(html);
                }
            }

            return bot.sendMessageExt(msg.chat.id, t("embassy.html.success"), msg);
        } catch (error) {
            logger.error(error);
            return bot.sendMessageExt(msg.chat.id, t("embassy.html.fail"), msg);
        }
    }

    @Route(["donationsummary", "textdonations"], OptionalParam(/(.*)/), match => [match[1]])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async sendDonationsSummaryHandler(bot: HackerEmbassyBot, msg: Message, fund?: string) {
        try {
            const selectedFund = fundsService.resolveCostsFund(fund);

            if (!selectedFund) throw new Error(`No fund ${fund} found`);

            const donations = fundsService.getDonationsForFund(selectedFund.id, true, true);
            const donationsSummary = await getFundDonationsSummary(selectedFund, donations);

            await EmbassyController.textinspaceHandler(
                bot,
                msg,
                `${donationsSummary.strings.fund_stats}    ${donationsSummary.strings.ranked_donations}`
            );
        } catch (error) {
            logger.error(error);
            await bot.sendMessageExt(msg.chat.id, t("funds.export.fail"), msg);
        }
    }

    @Route(["stopmedia", "stop"])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async stopMediaHandler(bot: HackerEmbassyBot, msg: Message, silentMessage: boolean = false) {
        void bot.sendChatAction(msg.chat.id, "upload_document", msg);

        try {
            await embassyService.stopMedia();

            if (!silentMessage) await bot.sendMessageExt(msg.chat.id, t("embassy.stop.success"), msg);
        } catch (error) {
            logger.error(error);
            if (!silentMessage) await bot.sendMessageExt(msg.chat.id, t("embassy.stop.fail"), msg);
        }
    }

    @Route(["availablesounds", "sounds"])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async availableSoundsHandler(bot: HackerEmbassyBot, msg: Message) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            const availableSounds = await embassyService.getSounds();
            const sounds = availableSounds.map(s => `#\`/play ${s}#\``).join("\n");

            await bot.sendMessageExt(msg.chat.id, t("embassy.availablesounds.success", { sounds }), msg);
        } catch (error) {
            logger.error(error);
            await bot.sendMessageExt(msg.chat.id, t("embassy.availablesounds.fail"), msg);
        }
    }

    static async voiceInSpaceHandler(bot: HackerEmbassyBot, msg: Message) {
        const context = bot.context(msg);
        const isTrustedOrMember = hasRole(context.user, "trusted", "member");
        const voiceFileId = msg.voice?.file_id;

        if (!context.isPrivate() || !voiceFileId || !isTrustedOrMember) return;

        try {
            const voice = Buffer.from(await bot.fetchFileAsBase64(voiceFileId), "base64");
            const fileId = addTemporaryFile(voice, "audio/ogg");

            return await EmbassyController.playinspaceHandler(bot, msg, `${apiConfig.publicUrl}/temp/${fileId}`);
        } catch (error) {
            logger.error(`Failed to play a voice message: ${(error as Error).message}`);

            return bot.sendMessageExt(msg.chat.id, t("embassy.play.fail"), msg);
        }
    }

    @Route(["playinspace", "play"], /(.*)/ims, match => [match[1]])
    @Route(["fartinspace", "fart"], null, () => ["fart"])
    @Route(["moaninspace", "moan"], null, () => ["moan"])
    @Route(["rickroll", "nevergonnagiveyouup"], null, () => ["rickroll"])
    @Route(["rzd"], null, () => ["rzd"])
    @Route(["adler"], null, () => ["adler"])
    @Route(["rfoxed", "rf0x1d"], null, () => ["rfoxed"])
    @Route(["nani", "omaewamoushindeiru"], null, () => ["nani"])
    @Route(["zhuchok", "zhenya", "anya", "zhanya"], null, () => ["zhuchok"])
    @Route(["badum", "badumtss"], null, () => ["badumtss"])
    @Route(["sad", "sadtrombone"], null, () => ["sad"])
    @Route(["dushno", "openwindow"], null, () => ["dushno"])
    @Route(["anthem", "uk", "british"], null, () => ["anthem"])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async playinspaceHandler(bot: HackerEmbassyBot, msg: Message, linkOrName: string, silentMessage: boolean = false) {
        void bot.sendChatAction(msg.chat.id, "upload_document", msg);

        try {
            if (!linkOrName) return bot.sendMessageExt(msg.chat.id, t("embassy.play.help"), msg);

            await embassyService.playSound(linkOrName);

            return !silentMessage && bot.sendMessageExt(msg.chat.id, t("embassy.play.success"), msg);
        } catch (error) {
            logger.error(error);
            return !silentMessage && bot.sendMessageExt(msg.chat.id, t("embassy.play.fail"), msg);
        }
    }

    @Route(["conditioner2", "lg", "ac2", "ac", "upac"], null, () => ["upstairs"])
    @Route(["conditioner", "conditioner1", "ac1", "prac", "midea"], null, () => ["private"])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async conditionerHandler(bot: HackerEmbassyBot, msg: Message, name: AvailableConditioner) {
        if (!bot.context(msg).isEditing) void bot.sendChatAction(msg.chat.id, "typing", msg);

        let text = t("embassy.conditioner.unavailable");
        const buttonFlags = ButtonFlags.Silent | ButtonFlags.Editing;

        const inline_keyboard = [
            [
                InlineButton(t("embassy.conditioner.buttons.turnon"), "acon", { flags: buttonFlags, params: name }),
                InlineButton(t("embassy.conditioner.buttons.turnoff"), "acoff", { flags: buttonFlags, params: name }),
                InlineButton(t("embassy.conditioner.buttons.preheat"), "preheat", { flags: buttonFlags, params: name }),
            ],
            [
                InlineButton(t("embassy.conditioner.buttons.more"), `acaddtemp`, { flags: buttonFlags, params: [name, 1] }),
                InlineButton(t("embassy.conditioner.buttons.less"), `acaddtemp`, { flags: buttonFlags, params: [name, -1] }),
            ],
            [
                InlineButton(t("embassy.conditioner.buttons.auto"), `acmode`, {
                    flags: buttonFlags,
                    params: [name, "heat_cool"],
                }),
                InlineButton(t("embassy.conditioner.buttons.heat"), `acmode`, { flags: buttonFlags, params: [name, "heat"] }),
                InlineButton(t("embassy.conditioner.buttons.cool"), `acmode`, { flags: buttonFlags, params: [name, "cool"] }),
                InlineButton(t("embassy.conditioner.buttons.dry"), `acmode`, { flags: buttonFlags, params: [name, "dry"] }),
            ],
            [
                InlineButton(t("status.buttons.refresh"), "conditioner", { flags: ButtonFlags.Editing, params: name }),
                InlineButton(t("basic.control.buttons.back"), "controlpanel", { flags: ButtonFlags.Editing }),
            ],
        ];

        try {
            const conditionerStatus = await embassyService.getConditionerStatus(name);

            text = t("embassy.conditioner.status", { name, conditionerStatus, firm: name === "private" ? "midea" : "lg" });
        } catch (error) {
            logger.error(error);
        } finally {
            await bot.sendOrEditMessage(
                msg.chat.id,
                text,
                msg,
                {
                    reply_markup: {
                        inline_keyboard,
                    },
                },
                msg.message_id
            );
        }
    }

    @Route(["mideaon", "acon", "ac1on"], null, () => ["private"])
    @Route(["lgon", "ac2on"], null, () => ["upstairs"])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async turnOnConditionerHandler(bot: HackerEmbassyBot, msg: Message, name: AvailableConditioner) {
        await EmbassyController.controlConditioner(bot, msg, name, ConditionerActions.POWER_ON, null);

        if (bot.context(msg).isButtonResponse) await EmbassyController.conditionerHandler(bot, msg, name);
    }

    @Route(["mideaoff", "acoff", "ac1off"], null, () => ["private"])
    @Route(["lgoff", "ac2off"], null, () => ["upstairs"])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async turnOffConditionerHandler(bot: HackerEmbassyBot, msg: Message, name: AvailableConditioner) {
        await EmbassyController.controlConditioner(bot, msg, name, ConditionerActions.POWER_OFF, null);

        if (bot.context(msg).isButtonResponse) await EmbassyController.conditionerHandler(bot, msg, name);
    }

    @Route(["mideaaddtemp", "acaddtemp", "ac1addtemp"], CaptureInteger, match => ["private", Number(match[1])])
    @Route(["lgaddtemp", "ac2addtemp"], CaptureInteger, match => ["upstairs", Number(match[1])])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async addConditionerTempHandler(bot: HackerEmbassyBot, msg: Message, name: AvailableConditioner, diff: number) {
        if (Number.isNaN(diff)) throw new Error("Invalid temperature difference");
        await EmbassyController.controlConditioner(bot, msg, name, ConditionerActions.TEMPERATURE, { diff });

        if (bot.context(msg).isButtonResponse) {
            await sleep(5000); // Updating the temperature is slow on Midea
            await EmbassyController.conditionerHandler(bot, msg, name);
        }
    }

    @Route(["mideatemp", "actemp", "ac1temp"], /(\d*)/, match => ["private", Number(match[1])])
    @Route(["lgtemp", "ac2temp"], /(\d*)/, match => ["upstairs", Number(match[1])])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async setConditionerTempHandler(bot: HackerEmbassyBot, msg: Message, name: AvailableConditioner, temperature: number) {
        if (Number.isNaN(temperature)) throw new Error("Invalid temperature");
        await EmbassyController.controlConditioner(bot, msg, name, ConditionerActions.TEMPERATURE, { temperature });
    }

    @Route(["mideamode", "acmode", "ac1mode"], /(\S+)/, match => ["private", Number(match[1])])
    @Route(["lgmode", "ac2mode"], /(\S+)/, match => ["upstairs", Number(match[1])])
    @FeatureFlag("embassy")
    @UserRoles(TrustedMembers)
    static async setConditionerModeHandler(
        bot: HackerEmbassyBot,
        msg: Message,
        name: AvailableConditioner,
        mode: ConditionerMode
    ) {
        await EmbassyController.controlConditioner(bot, msg, name, ConditionerActions.MODE, { mode });

        if (bot.context(msg).isButtonResponse) await EmbassyController.conditionerHandler(bot, msg, name);
    }

    @Route(["preheat"])
    @FeatureFlag("embassy")
    @UserRoles(Members)
    static async preheatHandler(bot: HackerEmbassyBot, msg: Message, name: AvailableConditioner) {
        await EmbassyController.controlConditioner(bot, msg, name, ConditionerActions.PREHEAT, {});

        if (bot.context(msg).isButtonResponse) await EmbassyController.conditionerHandler(bot, msg, name);
    }

    static async controlConditioner(
        bot: HackerEmbassyBot,
        msg: Message,
        name: AvailableConditioner,
        action: ConditionerActions,
        body: unknown
    ) {
        void bot.sendChatAction(msg.chat.id, "typing", msg);

        try {
            await embassyService.controlConditioner(name, action, body);

            await bot.sendMessageExt(msg.chat.id, t("embassy.conditioner.success"), msg);
        } catch (error) {
            logger.error(error);

            await bot.sendMessageExt(msg.chat.id, t("embassy.conditioner.fail"), msg);
        }
    }

    @Route(["txt2img", "img2img", "toimg", "sd", "generateimage"], OptionalParam(/(.*)/ims), match => [match[1]])
    @FeatureFlag("ai")
    @AllowedChats(PublicChats)
    static async stableDiffusiondHandler(bot: HackerEmbassyBot, msg: Message, prompt: string) {
        const photoId = msg.photo?.[0]?.file_id;

        if (msg.chat.id !== botConfig.chats.horny && !hasRole(bot.context(msg).user, "trusted", "member"))
            return bot.sendRestrictedMessage(msg);
        if (!prompt && !photoId) return bot.sendMessageExt(msg.chat.id, t("embassy.neural.sd.help"), msg);

        try {
            void bot.sendChatAction(msg.chat.id, "upload_document", msg);

            const [positive_prompt, negative_prompt] = prompt ? prompt.split("!=", 2).map(pr => pr.trim()) : ["", ""];
            const imageBuffer = await (photoId
                ? embassyService.img2img(positive_prompt, negative_prompt, await bot.fetchFileAsBase64(photoId))
                : embassyService.txt2img(positive_prompt, negative_prompt));

            return bot.sendPhotoExt(msg.chat.id, imageBuffer, msg, { noCache: true });
        } catch (error) {
            logger.error(error);
            return bot.sendMessageExt(msg.chat.id, t("embassy.neural.sd.fail"), msg);
        }
    }

    @Route(["models"])
    @FeatureFlag("ai")
    @AllowedChats(PublicChats)
    static async availableModelsHandler(bot: HackerEmbassyBot, msg: Message) {
        const openwebuiModels = await openwebui.getModels();
        const models = [neuralConfig.openai.model, ...openwebuiModels];
        const modelsList = TextGenerators.getModelsList(models, neuralConfig.openwebui.model);

        return bot.sendMessageExt(msg.chat.id, t("embassy.neural.models", { modelsList }), msg);
    }

    private static async sendOpenAiAnswer(
        bot: HackerEmbassyBot,
        msg: Message,
        combined: Optional<string>
    ): Promise<Nullable<{ message: Message; text: string }>> {
        const text = await openAI.askChat(combined ?? "", t("embassy.neural.contexts.default"));
        const message = await bot.sendMessageExt(msg.chat.id, text, msg, {
            parse_mode: "GFM",
            reply_parameters: { message_id: msg.message_id },
        });

        return message ? { message, text } : null;
    }

    // Lets a plain reply to one of our own LLM answers continue that conversation with the same
    // model, without the user having to type /ask again. Only called for replies to messages the
    // bot itself sent (core checks that before invoking this).
    static buildAskContinuation(bot: HackerEmbassyBot, msg: Message, parentEntry: MessageHistoryEntry): Optional<string> {
        const text = msg.text ?? msg.caption;
        if (!text) return undefined;

        return parentEntry.model ? `/ask ${parentEntry.model} ${text}` : `/ollama ${text}`;
    }

    // Best-effort AI answer for a message with no matching route, e.g. for @CabiaRangris.
    static async guessHandler(bot: HackerEmbassyBot, msg: Message, text: string): Promise<void> {
        try {
            const guess = await openAI.askChat(text, t("embassy.neural.contexts.guess"));
            await bot.sendMessageExt(msg.chat.id, "[ai generated] " + guess, msg);
        } catch (error) {
            logger.error(error);
        }
    }

    @Route(["ask"], OptionalParam(/(\S+?)(?: (.*))?/ims), match => [match[2], match[1]])
    @Route(["gpt"], OptionalParam(/(.*)/ims), match => [match[1], "gpt"])
    @Route(["glados"], OptionalParam(/(.*)/ims), match => [match[1], "glados"])
    @Route(["ollama", "llama", "lama", "openwebui", "ai", "llm", "owo"], OptionalParam(/(.*)/ims), match => [match[1]])
    @FeatureFlag("ai")
    @AllowedChats(PublicChats)
    static async askHandler(bot: HackerEmbassyBot, msg: Message, prompt?: string, model?: string) {
        const user = bot.context(msg).user;

        if (msg.chat.id !== botConfig.chats.horny && !hasRole(user, "trusted", "member")) return bot.sendRestrictedMessage(msg);

        const isOpenAiModel = model === "gpt" || model === neuralConfig.openai.model;
        const canUseImages = !isOpenAiModel;
        const maxReplyChainDepth = isOpenAiModel ? 5 : 100;

        const replyPrompt = bot.messageHistory.getReplyChainPrompt(msg, maxReplyChainDepth);
        const combined = prompt && replyPrompt ? `${replyPrompt}\n ${prompt}`.trim() : (prompt ?? replyPrompt);
        const photoId = canUseImages ? (extractPhotoId(msg.reply_to_message?.photo) ?? extractPhotoId(msg.photo)) : undefined;
        const imageBase64 = photoId ? await bot.fetchFileAsBase64(photoId) : undefined;

        const isEmptyPrompt = (canUseImages && !combined && !imageBase64) || (!canUseImages && !combined);

        if (isEmptyPrompt)
            return bot.sendMessageExt(msg.chat.id, t("embassy.neural.ask.help") + t("embassy.neural.ask.usage"), msg);

        const loading = setInterval(() => void bot.sendChatAction(msg.chat.id, "typing", msg), 5000);

        try {
            void bot.sendChatAction(msg.chat.id, "typing", msg);

            const result = isOpenAiModel
                ? await EmbassyController.sendOpenAiAnswer(bot, msg, combined)
                : await bot.sendStreamedMessage(
                      msg.chat.id,
                      await openwebui.generateOpenAiStream(combined ?? "", imageBase64, model),
                      msg,
                      { parse_mode: "GFM", reply_parameters: { message_id: msg.message_id } }
                  );

            if (result) {
                if (prompt)
                    bot.messageHistory.push(msg.chat.id, {
                        messageId: msg.message_id,
                        text: prompt,
                        from: msg.from ? effectiveName(msg.from) : undefined,
                        replyToMessageId: msg.reply_to_message?.message_id,
                    });

                bot.messageHistory.push(msg.chat.id, {
                    messageId: result.message.message_id,
                    text: stripThinkingScope(result.text),
                    from: bot.name,
                    replyToMessageId: msg.message_id,
                    model,
                });
            }

            return result?.message ?? null;
        } catch (error) {
            if (error instanceof MessageStreamingError && error.message === MODEL_NOT_FOUND_ERROR) {
                return bot.sendMessageExt(
                    msg.chat.id,
                    t("embassy.neural.ask.modelnotfound", { model }) + "\n" + t("embassy.neural.ask.usage"),
                    msg
                );
            }
            logger.error(error);

            return await bot.sendMessageExt(msg.chat.id, t("embassy.neural.ask.error"), msg);
        } finally {
            clearInterval(loading);
        }
    }

    @Route(["ena", "checkena", "checkoutages", "outages"])
    @FeatureFlag("outage")
    static async checkOutageMentionsHandler(bot: HackerEmbassyBot, msg?: Message) {
        const destinationChat = msg?.chat.id ?? botConfig.chats.alerts;
        const street = botConfig.outage.electricity.target;
        const endpoint = botConfig.outage.electricity.endpoint;

        try {
            const enaPageContent = await fetch(endpoint).then(res => res.text());
            const isElectricityOutage = enaPageContent.toLowerCase().includes(street.toLowerCase());
            const needToRespond = msg || bot.botState.flags.electricityOutageMentioned !== isElectricityOutage;

            if (!needToRespond) return;

            if (!msg) {
                bot.botState.flags.electricityOutageMentioned = isElectricityOutage;
                await bot.botState.persistFlags();
            }

            await bot.sendMessageExt(
                destinationChat,
                t(isElectricityOutage ? "embassy.ena.mentioned" : "embassy.ena.notmentioned", {
                    hystreet: street,
                    street: t("embassy.ena.street"),
                    link: endpoint,
                }),
                msg ?? null
            );
        } catch (error) {
            logger.error(error);
            if (msg) await bot.sendMessageExt(msg.chat.id, t("embassy.ena.fail"), msg);
        }
    }
}

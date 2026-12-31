import { promises as fs } from "node:fs";
import { Stream } from "node:stream";
import { EventEmitter } from "node:events";

import "reflect-metadata";

import config from "config";

import {
    TelegramBot,
    CallbackQuery,
    Chat,
    ChatId,
    ChatMemberUpdated,
    ChatPermissions,
    EditMessageCaptionParams,
    EditMessageCaptionResult,
    EditMessageMediaParams,
    EditMessageMediaResult,
    EditMessageReplyMarkupParams,
    EditMessageReplyMarkupResult,
    EditMessageTextParams,
    EditMessageTextResult,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    InputMediaPhoto,
    Message,
    MessageType,
    SendLocationParams,
    SendMessageParams,
    Update,
} from "node-telegram-bot-api";
import { withDir, withFile } from "tmp-promise";

import { BotConfig } from "@config";

import { Alias, User } from "@data/models";
import { UserRole } from "@data/types";

import logger from "@services/common/logger";
import { hasRole, isBanned, userService } from "@services/domain/user";

import { chunkSubstr, safeJsonParse, splitAtParagraphs } from "@utils/text";
import { hashMD5 } from "@utils/common";
import { readFileAsBase64 } from "@utils/filesystem";
import { DeltaStream } from "@services/neural/openwebui";
import telemetry from "@services/common/telemetry";

import t, { DEFAULT_LANGUAGE, isSupportedLanguage } from "../localization";
import { GFMToTelegramMarkdown, taggedMarkdownToTelegramMarkdownV2 } from "../converters";
import { effectiveName, GENERAL_TOPIC_ID, historyTopic, tgUserLink } from "../helpers";
import BotMessageContext from "./BotMessageContext";
import BotState from "./BotState";
import {
    DEFAULT_CLEAR_QUEUE_LENGTH,
    DEFAULT_CLEAR_QUEUE_TIMEOUT,
    DEFAULT_TEMPORARY_MESSAGE_TIMEOUT,
    FULL_PERMISSIONS,
    IGNORE_UPDATE_TIMEOUT,
    IMPERSONATION_MARKER,
    MAX_MESSAGE_LENGTH,
    POLLING_OPTIONS,
    RESTRICTED_PERMISSIONS,
} from "../constants";
import MessageHistory from "./MessageHistory";
import { executeOverTime, UserRateLimiter } from "./RateLimit";
import {
    BotAllowedReaction,
    BotCallbackHandler,
    BotCustomEvent,
    BotHandler,
    BotMessageContextMode,
    BotRoute,
    CallbackData,
    ChatMemberHandler,
    AskContinuationHandler,
    EditMessageMediaOptionsExt,
    GuessHandler,
    ITelegramUser,
    MatchMapperFunction,
    SerializedFunction,
    BotAssets,
    BotController,
    FileMeta,
    FileInput,
    MediaCacheOptions,
    WithMessageThreadId,
    EditMessageTextOptions,
    SendAnimationOptions,
    SendChatActionOptions,
    SendMessageOptions,
    SendPhotoOptions,
    SendMediaGroupOptions,
    SendLocationOptions,
} from "../types";
import { ButtonFlags, InlineButton, InlineButtonResult, resolveKeyboard } from "../inlineButtons";
import ChatBridge from "./ChatBridge";
import { isSummaryHistoryChat, PublicChats } from "../decorators";
import CommandRouter, { AddAliasResult, ResolvedRoute } from "./CommandRouter";
import MessageStreamer, { MessageStreamOptions } from "./MessageStreamer";

const botConfig = config.get<BotConfig>("bot");

// "wrong file identifier", "wrong remote file identifier", "FILE_REFERENCE_EXPIRED" etc.
export function isFileIdRejection(error: unknown): boolean {
    return error instanceof Error && /file/i.test(error.message);
}

// Retry as text only on definitive Telegram rejections. A transport failure
// may mean the rich message was already delivered.
function isRichSummaryRejection(error: unknown): boolean {
    if (error instanceof TelegramBot.errors.TelegramError) {
        return [400, 404, 413, 501].includes(error.response?.status ?? 0);
    }
    return error instanceof TelegramBot.errors.ParseError && [404, 501].includes(error.response?.status ?? 0);
}

// Telegram file_ids are base64url; local paths and URLs always contain "." "/" or ":"
const TELEGRAM_FILE_ID_REGEX = /^[\w-]{20,}$/;

// Not available through deeplinks and custom buttons, along with admin and accountant commands. One alias per command is enough
const NO_DEEPLINK_COMMANDS = [
    "ban",
    "clear",
    "close",
    "combine",
    "copy",
    "custom",
    "deletetopic",
    "die",
    "evict",
    "gaming",
    "inforce",
    "notify",
    "open",
    "outforce",
    "unlock",
];

// Allowed through deeplinks only without arguments
const NO_ARGS_FROM_DEEPLINK = ["costs", "token"];

// The only commands custom buttons can pass params to, as params skip the usual argument checks
const PARAMS_ALLOWED_FROM_BUTTONS = [
    "acaddtemp",
    "acmode",
    "acoff",
    "acon",
    "autoinside",
    "conditioner",
    "donatecrypto",
    "preheat",
    "printerstatus",
    "status",
    "webcam",
    "wiki",
];

// "/start cmd__a__b" becomes "/cmd a b", message modifiers like -silent are not accepted
function parseDeeplink(text?: string): Optional<string> {
    const match = /^\/start(?:@(\w+))? (.*)/.exec(text ?? "");

    if (!match) return undefined;

    const [, botName, rawPayload] = match;
    const payload = rawPayload.replaceAll("__", " ");

    if (!payload || (botName && botName !== botConfig.name)) return undefined;

    return /\s-/.test(` ${payload}`) ? "/start" : `/${payload}`;
}

const WelcomeMessageMap: {
    [x: number]: string | undefined;
} = {
    [botConfig.chats.main]: "service.welcome.main",
    [botConfig.chats.offtopic]: "service.welcome.offtopic",
    [botConfig.chats.key]: "service.welcome.key",
    [botConfig.chats.horny]: "service.welcome.horny",
};

export default class HackerEmbassyBot extends TelegramBot {
    public readonly name: string = botConfig.name;
    public readonly customEmitter = new EventEmitter();
    public readonly botState = new BotState(this);
    public readonly botMessageHistory = new MessageHistory(
        this.botState.createMessageLogStore("history"),
        botConfig.history.commandsLimit
    );
    public readonly messageHistory = new MessageHistory(
        this.botState.createMessageLogStore("messages"),
        botConfig.history.messagesLimit
    );
    public readonly assets: BotAssets = {
        images: {
            restricted: null,
            chatnotallowed: null,
        },
    };
    public pollingError: Error | null = null;
    public autoRemoveChats: number[] = [];
    public readonly chatBridge = new ChatBridge();

    // Routes
    private readonly commandRouter = new CommandRouter(botConfig.name);
    private readonly streamer = new MessageStreamer();
    private voiceHandler: BotHandler | null = null;
    private chatMemberHandler: ChatMemberHandler | null = null;
    private askContinuationHandler: AskContinuationHandler | null = null;
    private guessHandler: GuessHandler | null = null;

    // Context storage for user messages
    private readonly contextMap = new Map<Message, BotMessageContext>();
    private readonly guessIgnoreList = new Set(botConfig.guess.ignoreList);

    constructor(token: string) {
        // @ts-expect-error polling options type in the lib is a lie
        super(token, { polling: POLLING_OPTIONS });
    }

    public start() {
        this.on("message", message => void this.routeMessage(message));
        this.on("callback_query", callbackQuery => void this.routeCallback(callbackQuery));
        this.on("error", error => logger.error(error));
        this.on("polling_error", error => {
            this.pollingError = error;
            logger.error(error);
        });

        if (botConfig.features.voice && this.voiceHandler) this.on("voice", this.voiceHandler.bind(this, this));
        if (botConfig.features.greetings && this.chatMemberHandler) this.onExt("chat_member", this.chatMemberHandler);
        if (botConfig.features.reactions) this.on("message", message => void this.reactToMessage(message));

        void this.startPolling().then(() => logger.info(`--- Bot ${this.name} started polling ---`));
    }

    public get url(): string {
        return `https://t.me/${this.name}`;
    }

    processUpdate(update: Update): void {
        this.pollingError = null;
        super.processUpdate(update);
    }

    canUserCallCommand(user: Nullable<User>, command: string): boolean {
        return this.commandRouter.canUserCallCommand(user, command);
    }

    canCallCommandInChat(chatId: number, command: string): boolean {
        return this.commandRouter.canCallCommandInChat(chatId, command);
    }

    addAlias(alias: string, target: string, createdBy: number): AddAliasResult {
        return this.commandRouter.addAlias(alias, target, createdBy);
    }

    removeAlias(alias: string): boolean {
        return this.commandRouter.removeAlias(alias);
    }

    getAliases(): Alias[] {
        return this.commandRouter.getAliases();
    }

    canUserGuess(user: Nullable<User>, chat: Chat): boolean {
        if (!botConfig.features.ai || !user) return false;

        return (hasRole(user, "member", "trusted", "admin") && PublicChats.includes(chat.id)) || hasRole(user, "admin");
    }

    context(msg: Message): BotMessageContext {
        const existingContext = this.contextMap.get(msg);
        if (existingContext) return existingContext;

        if (!msg.from) throw new Error("Message missing the sender, aborting...");
        // TODO: remove this when the live messages will be fixed
        return this.startContext(msg, userService.prepareUser(msg.from));
    }

    startContext(msg: Message, user: User, command?: string) {
        const newContext = new BotMessageContext(user, msg, command);
        this.contextMap.set(msg, newContext);

        return newContext;
    }

    clearContext(msg: Message): void {
        this.contextMap.delete(msg);
    }

    // Runs a deferred action on the bot's own message (e.g. a background edit) with a context captured
    // from the original request: keeps its modes/thread and avoids creating a context for the bot as user
    async withContext<T>(target: Message, context: BotMessageContext, action: () => Promise<T>): Promise<T> {
        const borrowed = this.startContext(target, context.user, context.command);
        borrowed.mode = { ...context.mode };
        borrowed.messageThreadId = context.messageThreadId;
        borrowed.language = context.language;

        try {
            return await borrowed.run(action);
        } finally {
            this.clearContext(target);
        }
    }

    onExt(
        event: MessageType | "callback_query" | "chat_member",
        listener: BotHandler | BotCallbackHandler | ChatMemberHandler
    ): void {
        const newListener = (query: CallbackQuery | Message) => {
            listener.bind(this)(this, query as CallbackQuery & Message & ChatMemberUpdated);
        };

        super.on(event, newListener);
    }

    editMessageTextExt(text: string, msg: Message, options: EditMessageTextOptions): Promise<boolean | Message> {
        const { text: preparedText, options: preparedOptions } = this.applyMarkdown(text, options);
        const preparedOptionsWithThreadId = preparedOptions as WithMessageThreadId<EditMessageTextOptions>;
        preparedOptionsWithThreadId.message_thread_id = msg.message_thread_id;

        return this.editMessageText(preparedText, preparedOptionsWithThreadId);
    }

    sendPhotoExt(
        chatId: ChatId,
        photo: FileInput,
        msg: Message,
        options: SendPhotoOptions & MediaCacheOptions = {},
        fileOptions: FileMeta = {}
    ): Promise<Message> {
        return this.sendMediaExt(
            chatId,
            photo,
            msg,
            options,
            (chatIdToUse, source, sendOptions) => this.sendPhoto(chatIdToUse, source, sendOptions, fileOptions),
            message => message.photo?.[0]?.file_id
        );
    }

    sendAnimationExt(
        chatId: ChatId,
        animation: FileInput,
        msg: Message,
        options: SendAnimationOptions & MediaCacheOptions = {}
    ): Promise<Message> {
        return this.sendMediaExt(
            chatId,
            animation,
            msg,
            options,
            (chatIdToUse, source, sendOptions) => this.sendAnimation(chatIdToUse, source, sendOptions),
            message => message.animation?.file_id
        );
    }

    // Shared by sendPhotoExt/sendAnimationExt: mode resolution, inline keyboard stripping
    // in static mode, caption markdown conversion, file-id caching, pin-on-send and history push.
    // `send` performs the actual Telegram API call, `getFileId` reads back the id to cache.
    private async sendMediaExt<T extends SendPhotoOptions | SendAnimationOptions>(
        chatId: ChatId,
        media: FileInput,
        msg: Message,
        { noCache, ...sendOptions }: T & MediaCacheOptions,
        send: (chatIdToUse: ChatId, source: FileInput, options: WithMessageThreadId<T>) => Promise<Message>,
        getFileId: (message: Message) => Optional<string>
    ): Promise<Message> {
        const context = this.context(msg);
        let options = sendOptions as T;

        if (options.caption) {
            options.caption = taggedMarkdownToTelegramMarkdownV2(options.caption);
            options = this.withMarkdownV2({ ...options }) as T;
        }

        void this.sendChatAction(chatId, "upload_photo", msg);

        // file_ids are already cached by definition, streams can't be hashed
        const isFileId = typeof media === "string" && TELEGRAM_FILE_ID_REGEX.test(media);
        //@ts-expect-error typescript should filter ReadableStream from FileInput but it doesn't
        const mediaHash = noCache || isFileId || media instanceof Stream ? null : hashMD5(media);
        const cachedFileId = mediaHash ? this.botState.fileIdCache.get(mediaHash) : null;
        const preparedOptions = this.applyMessageContext(options, msg);
        let message: Message;

        try {
            message = await send(chatId, cachedFileId ?? media, preparedOptions);
        } catch (error) {
            if (!cachedFileId || !mediaHash || !isFileIdRejection(error)) throw error;

            // stale file_id (e.g. bot token changed): forget it and upload the original media again
            logger.warn(`Cached file_id for ${mediaHash} was rejected, re-uploading`);
            this.botState.fileIdCache.delete(mediaHash);
            message = await send(chatId, media, preparedOptions);
        }

        const newFileId = getFileId(message);

        if (mediaHash && newFileId && newFileId !== cachedFileId) this.botState.fileIdCache.set(mediaHash, newFileId);

        if (context.mode.pin) {
            this.tryPinChatMessage(message, context.user);
        }

        this.botMessageHistory.push(chatId, { messageId: message.message_id, text: message.caption });

        return message;
    }

    // Custom-keyed file_id cache, for media whose key is known before the bytes exist (e.g. rendered charts)
    getCachedFileId(key: string): Optional<string> {
        return this.botState.fileIdCache.get(key);
    }

    forgetFileId(key: string): void {
        this.botState.fileIdCache.delete(key);
    }

    cacheFileId(key: string, message: Message | boolean, replacePrefix?: string): void {
        const fileId = typeof message === "object" ? (message.photo?.at(-1)?.file_id ?? message.animation?.file_id) : undefined;
        if (fileId) this.botState.fileIdCache.set(key, fileId, replacePrefix);
    }

    async sendPhotos(
        chatId: ChatId,
        photos: Buffer[] | ArrayBuffer[],
        msg: Message,
        options: SendMediaGroupOptions = {}
    ): Promise<Message[]> {
        void this.sendChatAction(chatId, "upload_photo", msg);

        const buffers = photos.map(photo => (photo instanceof Buffer ? photo : Buffer.from(photo as ArrayBuffer)));
        const imageOpts = buffers.map(buf => ({ type: "photo", media: buf as unknown as string }));

        const messages = await super.sendMediaGroup(chatId, imageOpts, this.applyMessageContext(options, msg));

        for (const message of messages) {
            this.botMessageHistory.push(chatId, { messageId: message.message_id, text: message.caption });
        }

        return messages;
    }

    editPhoto(photo: Buffer | ArrayBuffer, msg: Message, options: EditMessageMediaOptionsExt = {}): Promise<Message | boolean> {
        const buffer = photo instanceof Buffer ? photo : Buffer.from(photo as ArrayBuffer);

        // TMP file because the lib doesn't support using buffers for editMessageMedia yet
        return withFile(async tmpFile => {
            await fs.writeFile(tmpFile.path, buffer);

            // caption must live inside the media object, editMessageMedia drops it otherwise
            const { caption, ...restOptions } = options;
            const imageOption = {
                type: "photo",
                media: `attach://${tmpFile.path}`,
                ...(caption ? { caption: taggedMarkdownToTelegramMarkdownV2(caption), parse_mode: "MarkdownV2" } : {}),
            } as InputMediaPhoto;

            // prepared also carries message_thread_id: the lib types omit it for edits, but it works
            const prepared = this.applyMessageContext(restOptions, msg);
            const reply_markup = prepared.reply_markup ?? { inline_keyboard: [] };

            let message: Message | boolean = false;

            try {
                message = await this.editMessageMedia(imageOption, {
                    ...prepared,
                    reply_markup,
                    chat_id: msg.chat.id,
                    message_id: msg.message_id,
                });
            } catch (error) {
                // only ignore not modified error
                if (error instanceof Error && !error.message.includes("message is not modified")) throw error;
            }

            return message;
        });
    }

    async sendLocationExt(
        chatId: ChatId,
        latitude: number,
        longitude: number,
        msg: Message,
        options: SendLocationOptions = {}
    ): Promise<Message> {
        return await this.sendLocation(chatId, latitude, longitude, this.applyMessageContext(options, msg));
    }

    sendAlert(text: string) {
        return this.sendMessageExt(botConfig.chats.alerts, text, null);
    }

    // TODO: add support for sending plain text and make it less bad
    sendStreamedMessage(
        chatId: ChatId,
        stream: DeltaStream,
        msg: Message,
        options: SendMessageOptions = {},
        streamOptions: MessageStreamOptions = {},
        onVisibleMessage?: (message: Message) => void
    ): Promise<Nullable<{ message: Message; text: string }>> {
        const requestedParseMode = options.parse_mode === "GFM" ? "GFM" : "";

        return this.streamer.sendStreamedMessage(
            stream,
            requestedParseMode,
            {
                onTyping: () => void this.sendChatAction(chatId, "typing", msg).catch(error => logger.warn(error)),
                sendText: async (text, parseMode) => {
                    const message = await this.sendMessageExt(chatId, text, msg, { ...options, parse_mode: parseMode });
                    if (message) onVisibleMessage?.(message);
                    return message;
                },
                editText: async (text, target, parseMode) => {
                    try {
                        const edited = await this.editMessageTextExt(text, target, {
                            chat_id: target.chat.id,
                            message_id: target.message_id,
                            parse_mode: parseMode,
                        });
                        if (edited) onVisibleMessage?.(typeof edited === "boolean" ? target : edited);
                        return edited;
                    } catch (error) {
                        if (error instanceof Error && error.message.includes("message is not modified")) return true;
                        throw error;
                    }
                },
            },
            { ...streamOptions, hiddenScope: "thinking" }
        );
    }

    async sendLlmReply(
        msg: Message,
        createStream: () => Promise<DeltaStream>,
        onError: (error: unknown) => string
    ): Promise<Nullable<{ message: Message; text: string }>> {
        const chatId = msg.chat.id;
        const options = { parse_mode: "GFM" as const, reply_parameters: { message_id: msg.message_id } };
        const progress = await this.sendMessageExt(chatId, t("embassy.neural.ask.progress"), msg, options);
        if (!progress) return null;

        const typing = setInterval(
            () => void this.sendChatAction(chatId, "typing", msg).catch(error => logger.warn(error)),
            5000
        );
        const delivery: { last?: Message } = {};
        try {
            const stream = await createStream();

            const result = await this.sendStreamedMessage(chatId, stream, msg, options, { initialMessage: progress }, message => {
                delivery.last = message;
            });
            if (result) return result;
            throw new Error("LLM returned no answer");
        } catch (error) {
            const failure = onError(error);
            await (delivery.last
                ? this.sendMessageExt(chatId, failure, msg, {
                      reply_parameters: { message_id: delivery.last.message_id, allow_sending_without_reply: true },
                  })
                : this.editMessageTextExt(failure, progress, { chat_id: chatId, message_id: progress.message_id }));
            return null;
        } finally {
            clearInterval(typing);
        }
    }

    // "GFM" is a custom parse_mode for text written in GitHub Flavored Markdown - it's converted to
    // real Telegram Markdown here, using options.baseUrl (if given) to resolve relative links/images.
    // With no parse_mode at all, text is assumed to use the bot's own #-escaped MarkdownV2 dialect.
    // Shared by sendMessageExt and editMessageTextExt, so neither loses this handling.
    private applyMarkdown<T extends SendMessageOptions | EditMessageTextOptions>(
        text: string,
        options: T
    ): { text: string; options: T } {
        if (options.parse_mode === "GFM") {
            return {
                text: GFMToTelegramMarkdown(text, options.baseUrl),
                options: {
                    ...options,
                    parse_mode: "MarkdownV2",
                    link_preview_options: options.link_preview_options ?? { is_disabled: true },
                },
            };
        }

        if (options.parse_mode === undefined) {
            return {
                text: taggedMarkdownToTelegramMarkdownV2(text),
                options: this.withMarkdownV2({ ...options }) as T,
            };
        }

        return { text, options };
    }

    async sendMessageExt(
        chatId: ChatId,
        text: string,
        msg: Nullable<Message>,
        options: SendMessageOptions = {}
    ): Promise<Nullable<Message>> {
        const { noHistory, ...sendOptions } = options;
        const { text: preparedText, options: preparedOptions } = this.applyMarkdown(text, sendOptions);

        const context = msg && this.context(msg);
        const mode = context?.mode;

        if (!msg || !mode?.silent) {
            const message = await this.sendMessage(chatId, preparedText, this.applyMessageContext(preparedOptions, msg));

            if (context?.user && mode?.pin) {
                this.tryPinChatMessage(message, context.user);
            }

            this.botMessageHistory.push(chatId, { messageId: message.message_id, text: noHistory ? "[hidden]" : text });

            return message;
        }

        return null;
    }

    async sendTemporaryMessage(
        chatId: ChatId,
        text: string,
        msg: Message,
        options: SendMessageOptions = {},
        timeout = DEFAULT_TEMPORARY_MESSAGE_TIMEOUT
    ): Promise<void> {
        const message = await this.sendMessageExt(chatId, text, msg, options);

        if (message) {
            setTimeout(() => {
                this.deleteMessage(msg.chat.id, message.message_id).catch(() => {});
                // try deleting the initial message if the bot has admin rights
                this.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
            }, timeout);
        }
    }

    tryPinChatMessage(message: Message, user: User) {
        if (hasRole(user, "admin", "member")) {
            this.pinChatMessage(message.chat.id, message.message_id, { disable_notification: true }).catch(error =>
                logger.error(error)
            );
        }
    }

    sendChatAction(chatId: ChatId, action: string, msg: Message, options: SendChatActionOptions = {}): Promise<boolean> {
        return super.sendChatAction(chatId, action, this.applyMessageContext(options, msg));
    }

    private async sendPlainSummaryPart(
        chatId: number,
        text: string,
        command: Nullable<Message>,
        reply: SendMessageOptions["reply_parameters"],
        progress?: Message
    ): Promise<Nullable<Message>> {
        const send = (parse_mode: "GFM" | "") =>
            progress
                ? this.editMessageTextExt(text, progress, { chat_id: chatId, message_id: progress.message_id, parse_mode })
                : this.sendMessageExt(chatId, text, command, { reply_parameters: reply, parse_mode });

        let result;
        try {
            result = await send("GFM");
        } catch (error) {
            if (!(error instanceof TelegramBot.errors.TelegramError) || error.response?.status !== 400) throw error;
            result = await send("");
        }
        if (typeof result === "boolean") return result ? (progress ?? null) : null;
        return result;
    }

    private sendRichSummaryPart(
        chatId: number,
        text: string,
        command: Nullable<Message>,
        reply: SendMessageOptions["reply_parameters"],
        progress?: Message
    ): Promise<Message> {
        const rich_message = JSON.stringify({ markdown: text });
        if (progress) {
            return this.http.request<Message>("editMessageText", {
                form: { chat_id: chatId, message_id: progress.message_id, rich_message },
            });
        }
        return this.http.request<Message>("sendRichMessage", {
            form: this.applyMessageContext({ chat_id: chatId, rich_message, reply_parameters: JSON.stringify(reply) }, command),
        });
    }

    async sendSummary(chatId: number, text: string, command: Nullable<Message>, progress?: Message): Promise<Nullable<Message>> {
        const reply = command ? { message_id: command.message_id, allow_sending_without_reply: true } : undefined;
        let lastMessage: Nullable<Message> = null;
        let editTarget = progress;

        const sendPlainParts = async (remaining: string) => {
            for (const part of splitAtParagraphs(remaining, 4096)) {
                if (!part.trim()) continue;
                const sent = await this.sendPlainSummaryPart(chatId, part, command, reply, editTarget);
                if (sent) {
                    lastMessage = sent;
                    editTarget = undefined;
                }
            }
            return lastMessage;
        };

        try {
            if (text.length <= 4096) return await sendPlainParts(text);

            const parts = splitAtParagraphs(text, 32768);
            for (const [index, part] of parts.entries()) {
                if (!part.trim()) continue;
                try {
                    lastMessage = await this.sendRichSummaryPart(chatId, part, command, reply, editTarget);
                    editTarget = undefined;
                } catch (error) {
                    if (!isRichSummaryRejection(error)) throw error;
                    return await sendPlainParts(parts.slice(index).join(""));
                }
            }
        } catch (error) {
            if (!lastMessage) throw error;

            logger.error(error);
            await this.sendMessageExt(chatId, t("service.tldr.partialDelivery"), command, { reply_parameters: reply }).catch(
                error => logger.error(error)
            );
        }

        return lastMessage;
    }

    async sendLongMessage(chatId: ChatId, text: string, msg: Message, options: SendMessageOptions = {}): Promise<void> {
        if (text.length <= MAX_MESSAGE_LENGTH) {
            await this.sendMessageExt(chatId, text, msg, options);
            return;
        }

        const messageResponses = chunkSubstr(text, MAX_MESSAGE_LENGTH)
            .map((chunk, index) => `📧 ${index + 1} часть 📧\n\n${chunk}\n📧 Конец части ${index + 1} 📧`)
            .map(chunk => () => this.sendMessageExt(chatId, chunk, msg, options));

        await executeOverTime(messageResponses);
    }

    private deleteQueue: number[] = [];
    private deleteTimeout: NodeJS.Timeout | null = null;

    // Prevents spamming delete messages to cause 429 errors
    async deleteMessageQueued(
        chatId: ChatId,
        messageId: number,
        timeout = DEFAULT_CLEAR_QUEUE_TIMEOUT,
        queueSize = DEFAULT_CLEAR_QUEUE_LENGTH
    ) {
        if (this.deleteQueue.length === queueSize) {
            const messages = this.deleteQueue;
            this.deleteQueue = [];
            await this.deleteMessages(chatId, messages);
        } else {
            this.deleteQueue.push(messageId);
            this.deleteTimeout ??= setTimeout(() => {
                void this.deleteMessages(chatId, this.deleteQueue);
                this.deleteQueue = [];
                this.deleteTimeout = null;
            }, timeout);
        }
    }

    private isBotCommand(text?: string): boolean {
        if (!text) return false;

        const botNameRequested = this.name ? /^\/\S+?@(\S+)/.exec(text)?.[1] : null;
        const forAnotherBot = !!botNameRequested && botNameRequested !== this.name;

        return text.startsWith("/") && !forAnotherBot;
    }

    private extractImpersonatedUser(text: string): string | number {
        const identifier = text.split(IMPERSONATION_MARKER)[1];
        return identifier.startsWith("@") ? identifier.slice(1) : Number.parseInt(identifier);
    }

    private resolveContinuationText(message: Message, commandText: string): string {
        if (!commandText || this.isBotCommand(commandText) || !message.reply_to_message || !this.askContinuationHandler)
            return commandText;

        const parentEntry = this.messageHistory.findByMessageId(message.chat.id, message.reply_to_message.message_id);

        if (parentEntry?.from !== this.name) return commandText;

        return this.askContinuationHandler(this, message, parentEntry) ?? commandText;
    }

    private isSameCommand(route: BotRoute, names: string[]): boolean {
        return names.some(name => this.commandRouter.getRoute(name)?.handler === route.handler);
    }

    // Whether a command can be prepared by one person and run by another
    private isAllowedForOthers(route: Optional<BotRoute>): route is BotRoute {
        if (!route) return false;
        if (route.userRoles.some(role => role === "admin" || role === "accountant")) return false;

        return !this.isSameCommand(route, NO_DEEPLINK_COMMANDS);
    }

    private isAllowedFromDeeplink({ route, text }: ResolvedRoute): boolean {
        const hasArgs = text.trim().includes(" ");

        return this.isAllowedForOthers(route) && !(hasArgs && this.isSameCommand(route, NO_ARGS_FROM_DEEPLINK));
    }

    // For buttons made from user input
    isAllowedButton({ callback_data }: InlineKeyboardButton): boolean {
        if (callback_data === undefined) return true;

        const data = safeJsonParse<CallbackData>(callback_data);

        if (!data?.cmd || data.vId !== undefined) return false;

        const route = this.commandRouter.getRoute(data.cmd);

        return (
            this.isAllowedForOthers(route) &&
            (data.params === undefined || this.isSameCommand(route, PARAMS_ALLOWED_FROM_BUTTONS))
        );
    }

    async routeMessage(message: Message) {
        try {
            // Skip old updates
            if (Math.abs(Date.now() / 1000 - message.date) > IGNORE_UPDATE_TIMEOUT) return;

            // Autoremove messages from some chats
            if (this.autoRemoveChats.includes(message.chat.id))
                return this.deleteMessageQueued(message.chat.id, message.message_id);

            // Forward messages between chats
            if (botConfig.features.chatbridge) {
                const adminId = this.chatBridge.getLinkedAdmin(message.chat.id);
                if (adminId)
                    return this.forwardMessage(adminId, message.chat.id, message.message_id).catch(error => logger.error(error));

                const chatId = this.chatBridge.getLinkedChat(message.chat.id);
                if (chatId && !message.text?.startsWith("/"))
                    return this.copyMessage(chatId, message.chat.id, message.message_id).catch(error => logger.error(error));
            }

            // Get command from message text or a deeplink
            const deeplink = parseDeeplink(message.text);
            const rawCommandText = deeplink ?? (message.text ?? message.caption)!;
            const commandText = botConfig.features.askContinuation
                ? this.resolveContinuationText(message, rawCommandText)
                : rawCommandText;

            const isCommand = this.isBotCommand(commandText);

            // If the message is not a command, we can skip or save it to history
            if (!isCommand) {
                const messageText = message.text ?? message.caption;
                if (
                    botConfig.features.history &&
                    message.from &&
                    !message.from.is_bot &&
                    isSummaryHistoryChat(message) &&
                    messageText
                ) {
                    this.messageHistory.push(message.chat.id, {
                        messageId: message.message_id,
                        topicId: historyTopic(message),
                        text: messageText,
                        from: effectiveName(message.from),
                        replyToMessageId: message.reply_to_message?.message_id,
                    });
                }

                return;
            }

            let resolved = this.commandRouter.resolveRoute(commandText);
            if (deeplink && !this.isAllowedFromDeeplink(resolved)) resolved = this.commandRouter.resolveRoute("/start");
            const { route, text, commandWithCase, command } = resolved;

            // Prepare context
            if (!message.from) throw new Error("Message missing the sender, aborting...");

            const actualUser = userService.prepareUser(message.from);
            const isAdmin = hasRole(actualUser, "admin");
            const impersonatedUser =
                isAdmin && text.includes(IMPERSONATION_MARKER) ? userService.getUser(this.extractImpersonatedUser(text)) : null;
            const user = impersonatedUser ?? actualUser;

            const messageContext = this.startContext(message, user, command);
            messageContext.language = isSupportedLanguage(user.language) ? user.language : DEFAULT_LANGUAGE;
            const topicId = historyTopic(message);
            messageContext.messageThreadId = topicId === GENERAL_TOPIC_ID ? undefined : topicId;

            // Try to guess the answer if no route is found for members, especially for @CabiaRangris
            if (!route) {
                // Unix paths like /usr/sbin/grub-probe are not commands
                const isPath = command.includes("/");

                if (!isPath && !this.guessIgnoreList.has(command) && this.canUserGuess(user, message.chat) && this.guessHandler) {
                    await messageContext.run(() => this.guessHandler!(this, message, text));
                }
                return;
            }

            telemetry.receivedCommandsCounter.inc({
                command: command,
            });

            // Check restritions
            if (isBanned(user)) return;

            const canSkipRestrictions = isAdmin && !impersonatedUser;

            if (!canSkipRestrictions && route.userRoles.length > 0 && !this.canUserCallCommand(user, command))
                return await messageContext.run(() => this.sendRestrictedMessage(message, route, "restricted"));
            if (!canSkipRestrictions && route.allowedChats.length > 0 && !this.canCallCommandInChat(message.chat.id, command))
                return await messageContext.run(() => this.sendRestrictedMessage(message, route, "chatnotallowed"));

            // Parse global modifiers and set them to the context
            let textToMatch = text.replace(commandWithCase, command);

            if (impersonatedUser) textToMatch = textToMatch.slice(0, textToMatch.indexOf(IMPERSONATION_MARKER)).trimEnd();

            for (const key of Object.keys(messageContext.mode)) {
                const modifier = new RegExp(String.raw`\s-${key}(?=\s|$)`);
                if (modifier.test(textToMatch)) messageContext.mode[key as keyof BotMessageContextMode] = true;
                textToMatch = textToMatch.replace(modifier, "");
            }

            messageContext.mode.live &&= hasRole(user, "member", "admin");
            messageContext.mode.secret = this.isSecretModeAllowed(message, messageContext);

            const matchedParams = this.commandRouter.matchParams(route, textToMatch);

            if (route.paramMapper && !matchedParams && !route.optional) return;

            await messageContext.run(() => route.handler(this, message, ...(matchedParams ?? [])));
        } catch (error) {
            logger.error(error);
        } finally {
            this.clearContext(message);
        }
    }

    async routeCallback(callbackQuery: CallbackQuery) {
        const msg = callbackQuery.message;

        try {
            await this.answerCallbackQuery(callbackQuery.id);

            if (!msg || !("from" in msg) || !msg.from) throw new Error("Callback query missing the sender, aborting...");

            await UserRateLimiter.throttled(this.callbackHandler.bind(this), msg.from.id)(callbackQuery, msg);
        } catch (error) {
            logger.error(error);
        } finally {
            if (msg) this.clearContext(msg);
        }
    }

    async callbackHandler(callbackQuery: CallbackQuery, msg: Message) {
        const isOwnButton = msg.reply_markup?.inline_keyboard.some(row =>
            row.some(button => button.callback_data === callbackQuery.data)
        );
        if (!isOwnButton) throw new Error(`Unknown callback data from ${callbackQuery.from.id}: ${callbackQuery.data}`);

        // Parse callback data
        msg.from = callbackQuery.from;
        const data = callbackQuery.data ? (JSON.parse(callbackQuery.data) as CallbackData) : undefined;
        if (!data) throw new Error("Missing calback query data");

        // Prepare context
        const user = userService.prepareUser(msg.from);
        const context = this.startContext(msg, user);
        context.messageThreadId = msg.message_thread_id;
        context.mode.secret = this.isSecretModeAllowed(msg, context);
        context.language = isSupportedLanguage(user.language) ? user.language : DEFAULT_LANGUAGE;
        context.isButtonResponse = true;

        if (isBanned(user)) return;

        // Extract command or user verification request
        if (data.vId)
            return callbackQuery.from.id === data.vId
                ? context.run(() => this.handleUserVerification(data.vId as number, data.params as string, msg))
                : null;

        if (!data.cmd) throw new Error("Missing calback command");

        // Check restritions
        if (!this.canUserCallCommand(user, data.cmd)) return;
        if (!hasRole(user, "admin") && !this.canCallCommandInChat(msg.chat.id, data.cmd)) return;

        // Get route handler
        const handler = this.commandRouter.getRoute(data.cmd)?.handler;
        if (!handler) throw new Error(`Route handler for ${data.cmd} does not exist`);

        telemetry.receivedCallbacksCounter.inc({
            command: data.cmd,
        });

        // Apply callback mode flags
        if (data.fs !== undefined) {
            if (data.fs & ButtonFlags.Silent) context.mode.silent = true;
            if (data.fs & ButtonFlags.Editing) context.isEditing = true;
        }

        // Call callback handler with params
        const params: [HackerEmbassyBot, Message, ...unknown[]] = [this, msg];

        if (data.params !== undefined) {
            if (Array.isArray(data.params)) params.push(...(data.params as unknown[]));
            else params.push(data.params);
        }

        await context.run(() => handler.apply(this, params));
    }

    private async handleUserVerification(vId: number, language: string, msg: Message) {
        try {
            const userChat = await this.getChat(vId);
            const success = userService.verifyUser({ id: userChat.id, username: userChat.username }, language);

            if (!success) throw new Error("Failed to verify user");

            for (const chatId of botConfig.moderatedChats)
                void this.unlockChatMember(chatId, userChat.id).catch(error => logger.error(error));

            await this.sendWelcomeMessage(msg.chat, userChat, language);
            await this.deleteMessage(msg.chat.id, msg.message_id);
        } catch (error) {
            logger.error(error);
        }
    }

    public async sendWelcomeMessage(chat: Chat, tgUser: ITelegramUser, language?: string) {
        const inline_keyboard = [[InlineButton(t("service.welcome.buttons.about"), "about", { deeplink: "always" })]];

        await this.sendMessageExt(
            chat.id,
            t(
                WelcomeMessageMap[chat.id] ?? "service.welcome.main",
                { botName: this.name, newMember: tgUserLink(tgUser) },
                language
            ),
            null,
            {
                reply_markup: {
                    inline_keyboard,
                },
            }
        );
    }

    async reactToMessage(message: Message) {
        try {
            const isBotMentioned = message.text?.match(/(^|\s)(бот([еуа]|ом)?|bot)(\s|,|\.|$)/giu);

            if (isBotMentioned) {
                await this.setMessageReactionEx(message.chat.id, message.message_id, "👀");
                return;
            }

            const isSecretMentioned = message.text?.match(
                /(^|\s|\/)(\u0063\u006F\u0063\u006B|\u043A\u043E\u043A|\u0434\u0438\u043A|\u0070\u0069\u0073\u006B\u0061)(\s|,|\.|$|@)/giu
            );

            if (isSecretMentioned) {
                await this.setMessageReactionEx(message.chat.id, message.message_id, "🌭");
                return;
            }

            const notTheRightChat = message.text?.match(/(^|\s)не тот чат(\s|,|\.|$)/giu);

            if (notTheRightChat) {
                await this.setMessageReactionEx(message.chat.id, message.message_id, "🍓");
                return;
            }
        } catch (error) {
            logger.error(error);
        }
    }

    public isSecretModeAllowed(message: Message, messageContext: BotMessageContext): boolean {
        const alwaysSecretChats = [botConfig.chats.key, botConfig.chats.alerts];

        if (alwaysSecretChats.includes(message.chat.id)) return true;

        if (messageContext.user.roles?.includes("member")) {
            return messageContext.isPrivate() || messageContext.mode.secret;
        }

        return false;
    }

    public async sendRestrictedMessage(message: Message, route?: BotRoute, type: keyof typeof this.assets.images = "restricted") {
        this.assets.images[type] ??= await fs.readFile(`./resources/images/errors/${type}.png`).catch(() => null);

        return this.assets.images[type]
            ? this.sendPhotoExt(message.chat.id, this.assets.images[type], message, {
                  caption: t(`general.errors.${type}`, { required: route ? route.userRoles.join(", ") : "someone else" }),
              })
            : this.sendMessageExt(
                  message.chat.id,
                  t(`general.errors.${type}`, { required: route ? route.userRoles.join(", ") : "someone else" }),
                  message
              );
    }

    addEventRoutes(
        voiceHandler: BotHandler,
        chatMemberHandler: ChatMemberHandler,
        askContinuationHandler: AskContinuationHandler,
        guessHandler: GuessHandler
    ) {
        this.voiceHandler = voiceHandler;
        this.chatMemberHandler = chatMemberHandler;
        this.askContinuationHandler = askContinuationHandler;
        this.guessHandler = guessHandler;
    }

    addController(controller: BotController) {
        this.commandRouter.addController(controller);
    }

    addRoute(
        aliases: string[],
        handler: BotHandler,
        paramRegex: Nullable<RegExp> = null,
        paramMapper: Nullable<MatchMapperFunction> = null,
        userRoles: UserRole[] = [],
        allowedChats: ChatId[] = []
    ): void {
        this.commandRouter.addRoute(aliases, handler, paramRegex, paramMapper, userRoles, allowedChats);
    }

    sendOrEditMessage(
        chatId: number,
        text: string,
        msg: Message,
        options: EditMessageTextOptions | SendMessageOptions,
        messageId: number
    ): Promise<Message | boolean | null> {
        return this.sendOrEdit(
            msg,
            () =>
                this.editMessageTextExt(text, msg, {
                    chat_id: chatId,
                    message_id: messageId,
                    ...(options as EditMessageTextOptions),
                }),
            () => this.sendMessageExt(chatId, text, msg, options)
        );
    }

    sendOrEditPhoto(
        chatId: number,
        photo: Buffer | ArrayBuffer,
        msg: Message,
        options: SendPhotoOptions & MediaCacheOptions
    ): Promise<Message | boolean | null> {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { noCache, ...editOptions } = options;

        return this.sendOrEdit(
            msg,
            () =>
                this.editPhoto(photo, msg, {
                    chat_id: chatId,
                    message_id: msg.message_id,
                    ...editOptions,
                } as EditMessageMediaOptionsExt),
            () => this.sendPhotoExt(chatId, photo as Buffer, msg, options)
        );
    }

    private async sendOrEdit<T>(msg: Message, edit: () => Promise<T>, send: () => Promise<T>): Promise<T | null> {
        if (!this.context(msg).isEditing) return send();

        try {
            return await edit();
        } catch {
            // Message was not modified
            return null;
        } finally {
            this.context(msg).isEditing = false;
        }
    }

    fetchFileAsBase64(fileId: string) {
        return withDir(
            async dir => {
                const photoPath = await this.downloadFile(fileId, dir.path);
                const fileString = await readFileAsBase64(photoPath);

                return fileString;
            },
            { unsafeCleanup: true }
        );
    }

    addLiveMessage(
        liveMessage: Message,
        event: BotCustomEvent,
        handler: (...args: unknown[]) => void,
        serializationData: SerializedFunction
    ) {
        const chatRecordIndex = this.botState.liveChats.findIndex(cr => cr.chatId === liveMessage.chat.id && cr.event === event);
        if (chatRecordIndex !== -1) this.customEmitter.removeListener(event, this.botState.liveChats[chatRecordIndex].handler);

        this.customEmitter.on(event, handler);
        const newChatRecord = {
            chatId: liveMessage.chat.id,
            handler,
            event,
            serializationData,
        };

        if (chatRecordIndex === -1) {
            this.botState.liveChats.push(newChatRecord);
        } else {
            this.botState.liveChats[chatRecordIndex] = newChatRecord;
        }

        this.botState.persistLiveChats();
    }

    //#region Chat member management extensions
    isChatMember(chatId: ChatId, userId: number): Promise<boolean> {
        return this.getChatMember(chatId, userId)
            .then(m => m.status !== "left" && m.status !== "kicked" && m.status !== "restricted")
            .catch(error => {
                logger.error(`Failed to get chat member ${userId} in chat ${chatId}`);
                logger.debug(error);

                return false;
            });
    }

    lockChatMember(chatId: ChatId, userId: number) {
        return this.restrictChatMember(chatId, userId, RESTRICTED_PERMISSIONS).catch(error => {
            logger.error(`Failed to lock user ${userId} in chat ${chatId}`);
            logger.debug(error);

            return false;
        });
    }

    unlockChatMember(chatId: ChatId, userId: number) {
        return this.restrictChatMember(chatId, userId, FULL_PERMISSIONS).catch(error => {
            logger.error(`Failed to unlock user ${userId} in chat ${chatId}`);
            logger.debug(error);

            return false;
        });
    }

    restrictChatMember(
        chatId: ChatId,
        userId: number,
        options: ChatPermissions & {
            until_date?: number;
            use_independent_chat_permissions?: boolean;
        }
    ) {
        return super.restrictChatMember(chatId, userId, options);
    }
    //#endregion

    // Per-message tweaks shared by the *Ext senders: static mode drops the keyboard, replies stay in their topic
    private applyMessageContext<T extends object>(options: T, msg: Nullable<Message>): WithMessageThreadId<T> {
        if (!msg) return options;

        const context = this.context(msg);
        return {
            ...options,
            ...(context.mode.static && "reply_markup" in options && { reply_markup: undefined }),
            message_thread_id: context.messageThreadId,
        };
    }

    // Applies inline button display/deeplink for the chat the message goes to. Runs on every send path;
    // reply keyboards and strings pass through.
    private applyButtonRules<T extends { reply_markup?: unknown } | undefined>(options: T, chatId?: ChatId): T {
        const markup = options?.reply_markup;
        if (!markup || typeof markup !== "object" || !("inline_keyboard" in markup)) return options;

        const inline_keyboard = resolveKeyboard(markup.inline_keyboard as InlineButtonResult[][], chatId);
        return { ...options, reply_markup: { ...markup, inline_keyboard } };
    }

    private withMarkdownV2(options: SendMessageOptions | EditMessageTextOptions): SendMessageOptions | EditMessageTextOptions {
        options.parse_mode = "MarkdownV2";
        options.link_preview_options = { is_disabled: true };

        return options;
    }

    setMessageReactionEx(chatId: ChatId, messageId: number, reaction: BotAllowedReaction): Promise<boolean> {
        return super.setMessageReaction(chatId, messageId, {
            reaction: [
                {
                    type: "emoji",
                    emoji: reaction,
                },
            ],
        });
    }

    deleteMessages(chatId: ChatId, messageIds: number[]): Promise<boolean> {
        return super.deleteMessages(chatId, messageIds);
    }

    //#region Base methods
    /*
     * Base TelegramBot methods, which should be used directly only in rare cases.
     * They don't know how to properly handle message context, message modes,
     * message threads, custom events etc, so use their extended versions outside of this class when possible.
     */

    /**
     * @deprecated Do not use directly
     * @see sendPhotoExt
     */
    sendPhoto(chatId: ChatId, photo: FileInput, options?: SendPhotoOptions, fileOptions?: FileMeta): Promise<Message> {
        return super.sendPhoto(chatId, photo, this.applyButtonRules(options, chatId), fileOptions);
    }

    /**
     * @deprecated Do not use directly
     * @see sendAnimationExt
     */
    sendAnimation(chatId: ChatId, animation: FileInput, options?: SendAnimationOptions): Promise<Message> {
        return super.sendAnimation(chatId, animation, this.applyButtonRules(options, chatId));
    }

    /**
     * @deprecated Do not use directly
     * @see sendMessageExt
     */
    sendMessage(chatId: ChatId, text: string, options?: Omit<SendMessageParams, "chat_id" | "text">): Promise<Message> {
        return super.sendMessage(chatId, text, this.applyButtonRules(options, chatId));
    }

    /**
     * @deprecated Do not use directly
     * @see editMessageTextExt
     */
    editMessageText(
        text: string | EditMessageTextParams,
        form?: Omit<EditMessageTextParams, "text">
    ): Promise<EditMessageTextResult> {
        return typeof text === "string"
            ? super.editMessageText(text, this.applyButtonRules(form ?? {}, form?.chat_id))
            : super.editMessageText(this.applyButtonRules(text, text.chat_id));
    }

    editMessageMedia(
        media: Parameters<TelegramBot["editMessageMedia"]>[0],
        form?: Omit<EditMessageMediaParams, "media">
    ): Promise<EditMessageMediaResult> {
        return super.editMessageMedia(media, this.applyButtonRules(form, form?.chat_id));
    }

    editMessageCaption(caption: string, form?: Omit<EditMessageCaptionParams, "caption">): Promise<EditMessageCaptionResult> {
        return super.editMessageCaption(caption, this.applyButtonRules(form, form?.chat_id));
    }

    editMessageReplyMarkup(
        replyMarkup: InlineKeyboardMarkup,
        form?: Omit<EditMessageReplyMarkupParams, "reply_markup">
    ): Promise<EditMessageReplyMarkupResult> {
        return super.editMessageReplyMarkup(
            { inline_keyboard: resolveKeyboard(replyMarkup.inline_keyboard, form?.chat_id) },
            form
        );
    }

    /**
     * @deprecated Do not use directly
     * @see sendLocationExt
     */
    sendLocation(
        chatId: ChatId,
        latitude: number,
        longitude: number,
        options?: Omit<SendLocationParams, "chat_id" | "latitude" | "longitude">
    ): Promise<Message> {
        return super.sendLocation(chatId, latitude, longitude, this.applyButtonRules(options, chatId));
    }

    /**
     * @deprecated Do not use directly
     * @see addRoute
     */
    onText(regexp: RegExp, callback: (msg: Message, match: RegExpExecArray | null) => void): void {
        return super.onText(regexp, callback);
    }
    //#endregion
}

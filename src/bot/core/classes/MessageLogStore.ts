import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import logger from "@services/common/logger";
import { readJsonFile, writeJsonFileAtomic } from "@utils/filesystem";

import { MessageHistoryEntry } from "../types";

export type ChatMessageLog = { [chatId: string]: Optional<MessageHistoryEntry[]> };

export interface MessageLogStore {
    loadAll(): ChatMessageLog;
    persist(chatId: string | number, entries: MessageHistoryEntry[]): void;
    clearAll(): void;
}

interface PendingMessageLogWrite {
    entries?: MessageHistoryEntry[];
    timer?: ReturnType<typeof setTimeout>;
    writing: boolean;
    retryDelayMs?: number;
    controller: AbortController;
}

/**
 * Persists one JSON file per chat under `dir`, so a write for one chat never touches another
 * chat's data and a crash mid-write can't corrupt more than that one chat's log.
 */
export class FileMessageLogStore implements MessageLogStore {
    private readonly writers = new Map<string, PendingMessageLogWrite>();

    constructor(
        private readonly dir: string,
        private readonly flushIntervalMs = 1000
    ) {}

    private filePath(chatId: string | number): string {
        return path.join(this.dir, `${chatId}.json`);
    }

    loadAll(): ChatMessageLog {
        const log: ChatMessageLog = {};

        if (!existsSync(this.dir)) return log;

        for (const file of readdirSync(this.dir)) {
            if (!file.endsWith(".json")) continue;

            const chatId = file.slice(0, -".json".length);
            const entries = readJsonFile<MessageHistoryEntry[]>(path.join(this.dir, file));

            if (entries) log[chatId] = entries;
        }

        return log;
    }

    persist(chatId: string | number, entries: MessageHistoryEntry[]): void {
        const key = String(chatId);
        let writer = this.writers.get(key);
        if (!writer) {
            writer = { writing: false, controller: new AbortController() };
            this.writers.set(key, writer);
        }

        writer.entries = entries;
        this.scheduleWrite(key, writer);
    }

    private scheduleWrite(chatId: string, writer: PendingMessageLogWrite): void {
        if (writer.timer || writer.writing) return;

        // Flush on a fixed interval after the first unsaved update. Continuous
        // messages in one topic must not delay saving the entire chat.
        writer.timer = setTimeout(() => void this.flush(chatId, writer), writer.retryDelayMs ?? this.flushIntervalMs);
        if (writer.retryDelayMs !== undefined) writer.timer.unref();
    }

    private async flush(chatId: string, writer: PendingMessageLogWrite): Promise<void> {
        writer.timer = undefined;
        const entries = writer.entries;
        if (!entries) return;

        writer.entries = undefined;
        writer.writing = true;
        try {
            await writeJsonFileAtomic(this.filePath(chatId), entries, writer.controller.signal);
            writer.retryDelayMs = undefined;
        } catch (error) {
            if (!writer.controller.signal.aborted) {
                logger.error(`Failed to persist message log for chat ${chatId}`);
                logger.error(error);
                writer.entries ??= entries;
                writer.retryDelayMs = Math.min((writer.retryDelayMs ?? this.flushIntervalMs) * 2, 30_000);
            }
        } finally {
            writer.writing = false;
        }

        if (writer.controller.signal.aborted) return;
        if (this.writers.get(chatId)?.entries) this.scheduleWrite(chatId, writer);
        else this.writers.delete(chatId);
    }

    clearAll(): void {
        for (const writer of this.writers.values()) {
            clearTimeout(writer.timer);
            writer.controller.abort();
        }
        this.writers.clear();

        if (!existsSync(this.dir)) return;

        for (const file of readdirSync(this.dir)) {
            if (file.endsWith(".json")) rmSync(path.join(this.dir, file));
        }
    }
}

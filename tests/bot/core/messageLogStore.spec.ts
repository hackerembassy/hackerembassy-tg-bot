import { FileMessageLogStore } from "@hackembot/core/classes/MessageLogStore";
import * as filesystem from "@utils/filesystem";

describe("FileMessageLogStore", () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it("flushes the quiet topic even while updates keep arriving in a sibling topic", async () => {
        jest.useFakeTimers();
        const write = jest.spyOn(filesystem, "writeJsonFileAtomic").mockResolvedValue();
        const store = new FileMessageLogStore("mock-history", 1000);
        const entries = [{ messageId: 1, topicId: 10, datetime: 1 }];
        store.persist(42, entries);

        for (const id of [2, 3, 4]) {
            await jest.advanceTimersByTimeAsync(250);
            entries.push({ messageId: id, topicId: 20, datetime: id });
            store.persist(42, entries);
        }
        expect(write).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(250);

        expect(write).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledWith(
            expect.stringContaining("42.json"),
            expect.arrayContaining([{ messageId: 1, topicId: 10, datetime: 1 }]),
            expect.any(AbortSignal)
        );
    });

    it("retries a failed write after the filesystem recovers without waiting for another message", async () => {
        jest.useFakeTimers();
        const entries = [{ messageId: 1, topicId: 10, datetime: 1 }];
        const write = jest
            .spyOn(filesystem, "writeJsonFileAtomic")
            .mockRejectedValueOnce(new Error("Mocked temporary filesystem failure"))
            .mockResolvedValue();
        const store = new FileMessageLogStore("mock-history", 1000);

        store.persist(42, entries);
        await jest.advanceTimersByTimeAsync(1000);
        expect(write).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(2000);
        expect(write).toHaveBeenCalledTimes(2);
        expect(write.mock.calls[1][1]).toEqual(entries);
    });

    it("serializes saves for a chat and aborts an in-flight write when clearing history", async () => {
        jest.useFakeTimers();
        const inFlight = Promise.withResolvers<void>();
        const write = jest.spyOn(filesystem, "writeJsonFileAtomic").mockReturnValueOnce(inFlight.promise).mockResolvedValue();
        const store = new FileMessageLogStore("mock-history", 1000);
        store.persist(42, [{ messageId: 1, datetime: 1 }]);
        await jest.advanceTimersByTimeAsync(1000);

        store.persist(42, [{ messageId: 2, datetime: 2 }]);
        await jest.advanceTimersByTimeAsync(1500);
        expect(write).toHaveBeenCalledTimes(1);

        const signal = write.mock.calls[0][2];
        store.clearAll();
        expect(signal?.aborted).toBe(true);
        inFlight.resolve();
        await jest.advanceTimersByTimeAsync(1500);
        expect(write).toHaveBeenCalledTimes(1);
    });
});

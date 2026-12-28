import request from "supertest";

import DoorLock, { UnlockMethod } from "@services/embassy/door";
import { fetchWithTimeout } from "@utils/network";

import spaceRouter from "@hackemapi/embassy/routers/space";

import { appWith } from "../helpers";

jest.mock("@services/embassy/door", () => ({
    __esModule: true,
    default: { unlock: jest.fn() },
    UnlockMethod: { MQTT: "MQTT", HTTP: "HTTP" },
}));
jest.mock("@services/embassy/hass", () => ({
    ...jest.requireActual<typeof import("@services/embassy/hass")>("@services/embassy/hass"),
    alarm: { disarm: jest.fn() },
}));

// Real bot client against the real router, so both sides have to agree on what gets signed
describe("Bot requests to the embassy service:", () => {
    const originalUnlockKey = process.env["UNLOCKKEY"];
    beforeAll(() => {
        process.env["UNLOCKKEY"] = "test-unlock-key";
    });
    afterAll(() => {
        process.env["UNLOCKKEY"] = originalUnlockKey;
    });

    test("an unlock request passes signature verification", async () => {
        // Imported here because the client reads the key when it's created
        const { default: embassyService } =
            jest.requireActual<typeof import("@services/embassy/embassy")>("@services/embassy/embassy");
        const app = appWith(spaceRouter, "/space");

        (DoorLock.unlock as jest.Mock).mockResolvedValueOnce(true);
        (fetchWithTimeout as jest.Mock).mockImplementationOnce(async (url: string, options: RequestInit) => {
            const response = await request(app)
                .post(new URL(url).pathname)
                .set(options.headers as Record<string, string>)
                .send(options.body as string);

            return { ok: response.status === 200, statusText: String(response.status) };
        });

        await embassyService.unlockDoorFor({ userid: 1, username: "tester 🚪" } as Parameters<
            typeof embassyService.unlockDoorFor
        >[0]);

        expect(DoorLock.unlock).toHaveBeenCalledWith(UnlockMethod.HTTP);
    });
});

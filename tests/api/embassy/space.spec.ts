import request from "supertest";

import { alarm, displays } from "@services/embassy/hass";
import DoorLock, { UnlockMethod } from "@services/embassy/door";
import { signRequest } from "@services/embassy/signature";

import { createSignedAuthMiddleware } from "@hackemapi/embassy/middleware";
import spaceRouter from "@hackemapi/embassy/routers/space";

import { appWith } from "../helpers";

// The real DoorLock/alarm/displays talk to MQTT/HTTP hardware
jest.mock("@services/embassy/door", () => ({
    __esModule: true,
    default: { unlock: jest.fn() },
    UnlockMethod: { MQTT: "MQTT", HTTP: "HTTP" },
}));
jest.mock("@services/embassy/hass", () => ({
    __esModule: true,
    alarm: { disarm: jest.fn() },
    displays: { showOnMatrix: jest.fn() },
}));

describe("Embassy HTTP API /space router:", () => {
    const app = appWith(spaceRouter, "/space", [createSignedAuthMiddleware()]);
    const secret = "test-unlock-key-of-32-characters!";

    const signed = (path: string, body: object) =>
        request(app)
            .post(path)
            .set("Authorization", signRequest(secret, { method: "POST", path, body: JSON.stringify(body) }))
            .send(body);

    const originalUnlockKey = process.env["UNLOCKKEY"];
    beforeAll(() => {
        process.env["UNLOCKKEY"] = secret;
    });
    afterAll(() => {
        process.env["UNLOCKKEY"] = originalUnlockKey;
    });
    afterEach(() => jest.clearAllMocks());

    test("/unlock requires a valid signature", async () => {
        const noAuth = await request(app).post("/space/unlock").send({});
        const badAuth = await request(app).post("/space/unlock").set("Authorization", "Bearer garbage").send({});

        (DoorLock.unlock as jest.Mock).mockResolvedValueOnce(true);
        const valid = await signed("/space/unlock", {});

        expect(noAuth.status).toBe(401);
        expect(badAuth.status).toBe(403);
        expect(valid.status).toBe(200);
        expect(DoorLock.unlock).toHaveBeenCalledTimes(1);
        expect(DoorLock.unlock).toHaveBeenCalledWith(UnlockMethod.MQTT);
    });

    test("/unlock rejects a replayed request", async () => {
        (DoorLock.unlock as jest.Mock).mockResolvedValue(true);
        const header = signRequest(secret, { method: "POST", path: "/space/unlock", body: "{}" });
        const send = () => request(app).post("/space/unlock").set("Authorization", header).send({});

        expect((await send()).status).toBe(200);
        expect((await send()).status).toBe(403);
        expect(DoorLock.unlock).toHaveBeenCalledTimes(1);
    });

    test("/unlock rejects everything when the service has an empty key", async () => {
        process.env["UNLOCKKEY"] = "";
        const unconfigured = appWith(spaceRouter, "/space", [createSignedAuthMiddleware()]);
        const header = signRequest("", { method: "POST", path: "/space/unlock", body: "{}" });
        const response = await request(unconfigured).post("/space/unlock").set("Authorization", header).send({});
        process.env["UNLOCKKEY"] = secret;

        expect(response.status).toBe(403);
        expect(DoorLock.unlock).not.toHaveBeenCalled();
    });

    test("/alarm only disarms with a valid signature and a 'disarm' state", async () => {
        const noAuth = await request(app).post("/space/alarm").send({ state: "disarm" });
        const badState = await signed("/space/alarm", { state: "arm" });
        const success = await signed("/space/alarm", { state: "disarm" });

        expect(noAuth.status).toBe(401);
        expect(badState.status).toBe(400);
        expect(success.status).toBe(200);
        expect(alarm.disarm).toHaveBeenCalledTimes(1);
    });

    test("/alarm is rate limited for signed requests only, separately from /unlock", async () => {
        for (let i = 0; i < 20; i++) await request(app).post("/space/alarm").send({});

        const statuses = [];
        for (let i = 0; i < 11; i++) statuses.push((await signed("/space/alarm", { state: "disarm" })).status);

        expect(statuses[0]).toBe(200);
        expect(statuses.at(-1)).toBe(429);

        (DoorLock.unlock as jest.Mock).mockResolvedValueOnce(true);
        expect((await signed("/space/unlock", {})).status).toBe(200);
    });

    test("/led-matrix requires a signature and a message", async () => {
        const noAuth = await request(app).post("/space/led-matrix").send({ message: "hi" });
        const missingMessage = await signed("/space/led-matrix", {});

        (displays.showOnMatrix as jest.Mock).mockImplementationOnce(async () => {});
        const success = await signed("/space/led-matrix", { message: "hi" });

        expect(noAuth.status).toBe(401);
        expect(missingMessage.status).toBe(400);
        expect(success.status).toBe(200);
        expect(displays.showOnMatrix).toHaveBeenCalledTimes(1);
    });
});

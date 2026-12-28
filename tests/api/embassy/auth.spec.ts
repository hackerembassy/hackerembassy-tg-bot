import request from "supertest";

import { app } from "@hackemapi/embassy";

jest.mock("@utils/network", () => ({
    __esModule: true,
    fetchWithTimeout: jest.fn(),
    arp: jest.fn().mockResolvedValue("aa:bb:cc:dd:ee:ff"),
}));

describe("Embassy HTTP API authentication:", () => {
    test.each(["/cameras/kitchen", "/devices/gaming/shutdown", "/screen/popup", "/space/led-matrix"])(
        "%s requires a signature",
        async path => {
            expect((await request(app).post(path)).status).toBe(401);
        }
    );

    test.each(["/devices/linkmac", "/healthcheck"])("%s is public", async path => {
        expect((await request(app).get(path)).status).toBe(200);
    });
});

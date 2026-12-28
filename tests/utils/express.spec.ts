import express, { Request, Response } from "express";
import request from "supertest";
import { Logger } from "winston";

import { createErrorMiddleware, extractToken, getRequestIp, RequestWithOptionalTokenBody } from "@utils/express";

function fakeRequest(overrides: Record<string, unknown>): RequestWithOptionalTokenBody {
    return { headers: {}, ...overrides } as unknown as RequestWithOptionalTokenBody;
}

describe("utils/express", () => {
    describe("extractToken", () => {
        it("reads a bearer token from the Authorization header", () => {
            const req = fakeRequest({ headers: { authorization: "Bearer abc123" } });

            expect(extractToken(req)).toBe("abc123");
        });

        it("falls back to a token header", () => {
            const req = fakeRequest({ headers: { token: "abc123" } });

            expect(extractToken(req)).toBe("abc123");
        });

        it("falls back to a token in the body", () => {
            const req = fakeRequest({ headers: {}, body: { token: "abc123" } });

            expect(extractToken(req)).toBe("abc123");
        });

        it("returns undefined when no token is present", () => {
            const req = fakeRequest({ headers: {}, body: {} });

            expect(extractToken(req)).toBeUndefined();
        });
    });

    describe("getRequestIp", () => {
        it("prefers X-Forwarded-For when present", () => {
            const req = {
                headers: { "x-forwarded-for": "1.2.3.4" },
                socket: { remoteAddress: "5.6.7.8" },
            } as unknown as Request;

            expect(getRequestIp(req)).toBe("1.2.3.4");
        });

        it("falls back to the socket's remote address", () => {
            const req = {
                headers: {},
                socket: { remoteAddress: "5.6.7.8" },
            } as unknown as Request;

            expect(getRequestIp(req)).toBe("5.6.7.8");
        });
    });
});

describe("createErrorMiddleware", () => {
    const logger = { error: jest.fn() } as unknown as Logger;

    it("does not return error details", async () => {
        const app = express();
        app.get("/", () => {
            throw new Error("secret detail");
        });
        app.use(createErrorMiddleware(logger));

        const response = await request(app).get("/");

        expect(response.status).toBe(500);
        expect(response.body).toEqual({ message: "Server error" });
    });

    it("keeps client error statuses", async () => {
        const app = express();
        app.get("/", () => {
            throw Object.assign(new Error("too large"), { status: 413 });
        });
        app.use(createErrorMiddleware(logger));

        expect((await request(app).get("/")).status).toBe(413);
    });

    it("passes the error on when a response was already sent", () => {
        const next = jest.fn();
        const error = new Error("late");
        const res = { headersSent: true, status: jest.fn() };

        createErrorMiddleware(logger)(error, { method: "GET", path: "/" } as Request, res as unknown as Response, next);

        expect(next).toHaveBeenCalledWith(error);
        expect(res.status).not.toHaveBeenCalled();
    });
});

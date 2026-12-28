import { ErrorRequestHandler, RequestHandler } from "express";
import { ParamsDictionary, Request } from "express-serve-static-core";
import { ParsedQs } from "qs";
import { Logger } from "winston";

// Optional type for a legacy hass module
export type RequestWithOptionalTokenBody = Request<
    ParamsDictionary,
    unknown,
    Optional<{ token?: string }>,
    ParsedQs,
    Record<string, unknown>
>;

export function createErrorMiddleware(logger: Logger): ErrorRequestHandler {
    return function handleError(err: Error, req, res, next) {
        if (err instanceof SyntaxError && "status" in err && "body" in err && err.status === 400) {
            // Check for syntax errors from body-parser
            res.status(400).send({ error: "Invalid JSON in body" });
            return;
        }

        logger.error(`${req.method} ${req.path} failed: ${err.stack ?? err.message}`);

        // Too late to respond, let express close the connection
        if (res.headersSent) return next(err);

        // Keep client errors such as a too large body, never send details
        const { status } = err as Error & { status?: number };
        if (status && status >= 400 && status < 500) res.status(status).json({ message: "Bad request" });
        else res.status(500).json({ message: "Server error" });
    };
}

export function createDebugMiddleware(): RequestHandler {
    return function debug(req, res, next): void {
        const { method, originalUrl, headers } = req;
        const authorization = headers.authorization && "[redacted]";
        // eslint-disable-next-line no-console
        console.log({ method, originalUrl, headers: { ...headers, authorization }, body: req.body as unknown });
        next();
    };
}

// Supports token in headers, query params, and body for legacy hass modules
export function extractToken(req: RequestWithOptionalTokenBody): string | undefined {
    if (req.headers.authorization?.startsWith("Bearer ")) return req.headers.authorization.slice(7);

    if (typeof req.headers["token"] === "string") return req.headers["token"];

    return req.body?.token;
}

export function getRequestIp(req: Request): string | undefined {
    const forwardedFor = req.headers["x-forwarded-for"];
    const ip = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;

    return ip ?? req.socket.remoteAddress ?? req.ip;
}

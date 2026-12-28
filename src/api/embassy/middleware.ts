import { RequestHandler } from "express";
import { Request } from "express-serve-static-core";

import { createSignatureVerifier } from "@services/embassy/signature";
import logger from "@services/common/logger";

// Requests are signed because we are too lazy to setup https on the embassy service
export function createSignedAuthMiddleware(): RequestHandler {
    let verifier: Optional<ReturnType<typeof createSignatureVerifier>>;

    return function signedAuth(req: Request, res, next) {
        const header = req.headers.authorization;

        if (!header) {
            logger.info(`Got ${req.originalUrl} request without authorization header from ${req.ip}`);
            res.status(401).send({ message: "Authorization header is required" });
            return;
        }

        const secret = process.env["UNLOCKKEY"];
        // Never verify against an empty key: anyone can sign with it
        if (secret && secret.length > 0) verifier ??= createSignatureVerifier(secret);

        const request = { method: req.method, path: req.originalUrl, body: JSON.stringify(req.body ?? {}) };

        const rejection = verifier ? verifier(header, request) : "UNLOCKKEY is empty";

        if (rejection) {
            logger.info(`Rejected ${req.originalUrl} request from ${req.ip}: ${rejection}`);
            res.status(403).send({ message: "Invalid signature" });
            return;
        }

        next();
    };
}

export function createRateLimitMiddleware(limit: number, windowMs: number): RequestHandler {
    let recent: number[] = [];

    return function rateLimit(req: Request, res, next) {
        const now = Date.now();
        recent = recent.filter(time => now - time < windowMs);

        if (recent.length >= limit) {
            logger.info(`Rate limited ${req.originalUrl} request from ${req.ip}`);
            res.status(429).send({ message: "Too many requests" });
            return;
        }

        recent.push(now);
        next();
    };
}

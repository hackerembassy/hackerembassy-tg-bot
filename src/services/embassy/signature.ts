import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SIGNATURE_SCHEME = "HMAC-SHA256";
export const SIGNATURE_MAX_SKEW_MS = 30_000;

export type SignedRequest = {
    method: string;
    /** Path with query string, e.g. /space/unlock */
    path: string;
    /** Serialized JSON body, "{}" when there is none */
    body: string;
};

function digest(secret: string, request: SignedRequest, timestamp: string, nonce: string): Buffer {
    const bodyHash = createHash("sha256").update(request.body).digest("hex");
    const payload = [request.method.toUpperCase(), request.path, timestamp, nonce, bodyHash].join("\n");

    return createHmac("sha256", secret).update(payload).digest();
}

export function signRequest(secret: string, request: SignedRequest): string {
    const timestamp = Date.now().toString();
    const nonce = randomBytes(16).toString("hex");
    const signature = digest(secret, request, timestamp, nonce).toString("hex");

    return `${SIGNATURE_SCHEME} ${timestamp}.${nonce}.${signature}`;
}

// Nonces live in memory: each service instance rejects only the replays it has seen itself
export function createSignatureVerifier(secret: string) {
    const usedNonces = new Map<string, number>();

    /** Returns why the request is rejected, or null if it's accepted */
    return function verify(header: string, request: SignedRequest): Nullable<string> {
        const match = /^HMAC-SHA256 (\d{1,15})\.([\da-f]{32})\.([\da-f]{64})$/.exec(header);
        if (!match) return "malformed header";

        const [, timestamp, nonce, signature] = match;
        const now = Date.now();

        if (!timingSafeEqual(Buffer.from(signature, "hex"), digest(secret, request, timestamp, nonce))) return "wrong signature";

        const age = now - Number(timestamp);
        if (Math.abs(age) > SIGNATURE_MAX_SKEW_MS) return `expired, clocks differ by ${Math.round(age / 1000)}s`;

        for (const [used, expiresAt] of usedNonces) {
            if (expiresAt < now) usedNonces.delete(used);
        }

        if (usedNonces.has(nonce)) return "replayed";

        usedNonces.set(nonce, Number(timestamp) + SIGNATURE_MAX_SKEW_MS);

        return null;
    };
}

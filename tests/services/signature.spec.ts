import { createSignatureVerifier, SIGNATURE_MAX_SKEW_MS, signRequest } from "@services/embassy/signature";

const secret = "a".repeat(32);
const request = { method: "POST", path: "/space/unlock", body: '{"method":"HTTP"}' };

describe("Embassy request signature:", () => {
    afterEach(() => jest.useRealTimers());

    test("accepts a signed request only once", () => {
        const verify = createSignatureVerifier(secret);
        const header = signRequest(secret, request);

        expect(verify(header, request)).toBeNull();
        expect(verify(header, request)).toBe("replayed");
    });

    test.each([
        ["method", { ...request, method: "GET" }],
        ["path", { ...request, path: "/space/alarm" }],
        ["body", { ...request, body: "{}" }],
    ])("rejects a changed %s", (_, changed) => {
        expect(createSignatureVerifier(secret)(signRequest(secret, request), changed)).toBe("wrong signature");
    });

    test("rejects another secret and malformed headers", () => {
        const verify = createSignatureVerifier(secret);

        expect(verify(signRequest("b".repeat(32), request), request)).toBe("wrong signature");
        expect(verify("Bearer garbage", request)).toBe("malformed header");
    });

    test.each([-1, 1])("rejects a timestamp outside the allowed skew (%i)", direction => {
        jest.useFakeTimers({ now: 1_000_000 });
        const header = signRequest(secret, request);
        jest.setSystemTime(1_000_000 + direction * (SIGNATURE_MAX_SKEW_MS + 1));

        expect(createSignatureVerifier(secret)(header, request)).toMatch("expired");
    });
});

import { Response, Router } from "express";

import { alarm, displays } from "@services/embassy/hass";
import logger from "@services/common/logger";
import DoorLock, { UnlockMethod } from "@services/embassy/door";

import { createRateLimitMiddleware, createSignedAuthMiddleware } from "../middleware";

const router = Router();

// Checked again here, on top of the app wide auth. A separate instance, so it doesn't count as a replay
const signedAuthRequired = createSignedAuthMiddleware();
// Applied after auth, so unsigned requests can't use up the limit
const unlockRateLimit = createRateLimitMiddleware(10, 60_000);
const alarmRateLimit = createRateLimitMiddleware(10, 60_000);

router.post(
    "/unlock",
    signedAuthRequired,
    unlockRateLimit,
    async (req: RequestWithBody<{ method?: "MQTT" | "HTTP"; from?: string }>, res: Response) => {
        try {
            const method = req.body.method === "HTTP" ? UnlockMethod.HTTP : UnlockMethod.MQTT;
            logger.info(`Door unlock requested by ${req.body.from ?? "unknown"}`);
            const success = await DoorLock.unlock(method);

            if (!success) return void res.status(500).send({ message: `Failed to unlock the door using ${method}` });

            res.status(200).send({ message: `Door is unlocked using ${method}` });
        } catch {
            res.status(500).send({ error: "Failed to unlock the door" });
        }
    }
);

router.post("/alarm", signedAuthRequired, alarmRateLimit, async (req: RequestWithBody<{ state?: "disarm" }>, res: Response) => {
    try {
        if (req.body.state !== "disarm") return void res.status(400).send("Unsupported alarm state");

        await alarm.disarm();
        logger.info(`Alarm is ${req.body.state}`);

        res.sendStatus(200);
    } catch {
        res.status(500).send({ error: "Failed to change the alarm state" });
    }
});

router.post("/led-matrix", async (req: RequestWithBody<{ message?: string }>, res, next) => {
    try {
        if (!req.body.message) return res.sendStatus(400).send({ message: "Message is required" });

        await displays.showOnMatrix(req.body.message);

        return res.sendStatus(200);
    } catch (error) {
        next(error);
        return;
    }
});

export default router;

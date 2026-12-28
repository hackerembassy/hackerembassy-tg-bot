import path from "node:path";

import config from "config";
import express from "express";

import { EmbassyApiConfig } from "@config";
import logger from "@services/common/logger";
import { catErrorPage } from "@utils/html";
import { createDebugMiddleware, createErrorMiddleware } from "@utils/express";
import { PROJECT_ROOT } from "@utils/filesystem";

import { createSignedAuthMiddleware } from "./middleware";
import spaceRouter from "./routers/space";
import speakerRouter from "./routers/speaker";
import neuralRouter from "./routers/neural";
import devicesRouter, { publicDevicesRouter } from "./routers/devices";
import printersRouter from "./routers/printers";
import climateRouter from "./routers/climate";
import camerasRouter from "./routers/cameras";
import screenRouter from "./routers/screen";

const embassyApiConfig = config.get<EmbassyApiConfig>("embassy-api");
const port = embassyApiConfig.service.port;
export const app = express();
const staticPath = path.join(PROJECT_ROOT, embassyApiConfig.service.static);

app.use(express.json());
if (process.env["BOTDEBUG"] === "true") app.use(createDebugMiddleware());
app.use(express.static(staticPath));
// Public routes go above the auth middleware
app.use("/devices", publicDevicesRouter);
app.get("/healthcheck", (_, res, next) => {
    try {
        res.sendStatus(200);
    } catch (error) {
        next(error);
    }
});

app.use(createSignedAuthMiddleware());

app.use("/space", spaceRouter);
app.use("/speaker", speakerRouter);
app.use("/neural", neuralRouter);
app.use("/devices", devicesRouter);
app.use("/printers", printersRouter);
app.use("/climate", climateRouter);
app.use("/cameras", camerasRouter);
app.use("/screen", screenRouter);

app.get("/{*splat}", (_, res) => {
    res.status(404).send(catErrorPage(404));
});

app.use(createErrorMiddleware(logger));

export function StartEmbassyApi() {
    const unlockKey = process.env["UNLOCKKEY"];
    if (!(unlockKey && unlockKey.length > 0)) throw new Error("UNLOCKKEY must not be empty");

    app.listen(port);
    logger.info(`Embassy Api is ready to accept requests on port ${port}`);
}

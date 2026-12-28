import fs from "node:fs";
import path from "node:path";

import config from "config";
import cors from "cors";
import express from "express";
import swaggerUi from "swagger-ui-express";
import promBundle from "express-prom-bundle";

import bot from "@hackembot/instance";

import { BotApiConfig } from "@config";
import logger from "@services/common/logger";
import { catErrorPage } from "@utils/html";
import { createErrorMiddleware } from "@utils/express";

import { PROJECT_ROOT } from "@utils/filesystem";

import apiRouter from "./routers/api";
import textRouter from "./routers/text";
import mcpRouter from "./routers/mcp";
import tempRouter from "./routers/temp";
import { authentificate } from "./middleware";

const apiConfig = config.get<BotApiConfig>("api");
const app = express();
const port = apiConfig.port;

app.use(cors());
app.use(express.json());
app.use("/static", express.static(path.join(PROJECT_ROOT, apiConfig.static)));

// Add Swagger if exists
try {
    const swaggerFile = fs.readFileSync(path.resolve(PROJECT_ROOT, "src/api/bot/swagger-schema.json"));
    const swaggerDocument = JSON.parse(swaggerFile.toString()) as swaggerUi.JsonObject;
    app.use("/swagger", swaggerUi.serve, swaggerUi.setup(swaggerDocument));
} catch (error) {
    logger.error(error);
}
// Before metrics, so file ids don't appear in them
app.use("/temp", tempRouter);
// Prometheus metrics
app.use(
    promBundle({
        includeMethod: true,
        includePath: true,
        includeStatusCode: true,
        promClient: {
            collectDefaultMetrics: {},
        },
    })
);

// Routes
app.use("/text", textRouter);
app.use("/api", apiRouter);
if (apiConfig.features.mcp) app.use("/mcp", authentificate, mcpRouter);

app.get("/healthcheck", (_, res, next) => {
    try {
        if (bot.pollingError) {
            res.status(500).send({ error: "Polling error" });
        } else res.sendStatus(200);
    } catch (error) {
        next(error);
    }
});

app.get("/{*splat}", (_, res) => {
    res.status(404).send(catErrorPage(404));
});

app.use(createErrorMiddleware(logger));

export function StartSpaceApi() {
    app.listen(port);
    logger.info(`Bot Api is ready to accept requests on port ${port}`);
    if (apiConfig.features.mcp) logger.info(`MCP API is enabled`);
}

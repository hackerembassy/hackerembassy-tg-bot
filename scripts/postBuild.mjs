/* eslint-disable no-console */
import { existsSync } from "node:fs";

import { copy, ensureDir } from "fs-extra";

async function postbuild() {
    try {
        await copy("./resources", "./dist/resources");
        await copy("./src/data/migrations", "./dist/src/data/migrations");
        // Only seed dist with a db, never overwrite the one a built bot is already using
        if (!existsSync("./dist/db/data.db")) {
            await copy("./db", "./dist/db").catch(() => console.warn("No db directory found, skipping copy"));
        }
        await copy("./config", "./dist/config");
        await copy("./src/api/bot/swagger-schema.json", "./dist/src/api/bot/swagger-schema.json");
        await copy("./package.json", "./dist/package.json");

        await ensureDir("./dist/log");

        console.log("Postbuild completed successfully");
    } catch (error) {
        console.error(error);
    }
}

await postbuild();

export default postbuild;

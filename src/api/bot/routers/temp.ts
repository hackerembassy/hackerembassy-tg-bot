import { Router } from "express";

import { getTemporaryFile } from "@utils/filesystem";

const router = Router();

router.get("/:id", (req, res) => {
    const file = getTemporaryFile(req.params.id);

    if (!file) return void res.sendStatus(404);

    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).type(file.contentType).send(file.data);
});

export default router;

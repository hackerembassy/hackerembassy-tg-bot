import { Router, Request } from "express";
import config from "config";

import { User } from "@data/models";

import { getFundDonationsSummary } from "@services/domain/funds/reports";
import { spaceService } from "@services/domain/space";
import { fundsService, SponsorshipLevel, SponsorshipLevelToName } from "@services/domain/funds";
import logger from "@services/common/logger";
import embassyService from "@services/embassy/embassy";
import { hasRole, userService } from "@services/domain/user";
import { SERVICE_USERS } from "@data/seed";

import bot from "@hackembot/instance";
import FundsController from "@hackembot/controllers/funds";
import { formatMonospaced, userLink } from "@hackembot/core/helpers";
import { BotConfig } from "@config";

import { getRequestIp } from "@utils/express";

import wikiRouter from "./wiki";
import embassyRouter from "./embassy";
import { spaceApiTemplate } from "../templates";
import { authentificate, allowTrustedMembers, allowMembers, allowSpecialEntities } from "../middleware";

const botConfig = config.get<BotConfig>("bot");

// Router
const apiRouter = Router();
apiRouter.use(authentificate);
apiRouter.use("/wiki", wikiRouter);
apiRouter.use("/embassy", embassyRouter);

// Helpers
const isFromMemberOrHass = (req: Request): boolean =>
    req.entity === "hass" || (!!req.user && hasRole(req.user as User, "member"));

// Routes
apiRouter.get("/space", (_, res) => {
    const status = spaceService.getState();
    const inside = userService.getPeopleInside();

    if (!spaceApiTemplate)
        return void res.status(500).json({
            error: "SpaceApi template is not defined",
        });

    res.json({
        ...spaceApiTemplate,
        state: {
            open: !!status.open,
            message: status.open ? "open for public" : "closed for public",
            trigger_person: status.changer.username,
        },
        sensors: {
            people_now_present: [{ value: inside.length }],
        },
    });
});

apiRouter.get("/status", (req, res) => {
    const status = spaceService.getState();

    const inside = userService.getPeopleInside(isFromMemberOrHass(req)).map(p => {
        return {
            username: p.user.username,
            dateChanged: p.date,
        };
    });
    const planningToGo = userService.getPeopleGoing().map(p => {
        return {
            username: p.user.username,
            dateChanged: p.date,
        };
    });

    res.json({
        open: status.open,
        dateChanged: status.date,
        changedBy: status.changer.username,
        inside,
        planningToGo,
    });
});

apiRouter.get("/inside", (req, res) => {
    const inside = userService.getPeopleInside(isFromMemberOrHass(req)).map(({ date, until, status, type, user }) => ({
        date,
        until,
        status,
        type,
        user: { username: user.username, first_name: user.first_name, roles: user.roles, emoji: user.emoji },
    }));
    res.json(inside);
});

// Legacy HASS api
apiRouter.get("/insidecount", (req, res) => {
    try {
        const inside = userService.getPeopleInside(isFromMemberOrHass(req));
        res.status(200).send(inside.length.toString());
    } catch {
        res.status(500).send("-1");
    }
});

apiRouter.post("/setgoing", allowTrustedMembers, (req, res) => {
    /*  #swagger.requestBody = {
                required: true,
                content: {
                    "application/json": {
                        schema: { $ref : '#/definitions/going' }  
                    }
                }
            
        } */
    try {
        const body = req.body as { isgoing: boolean; message?: string };

        if (typeof body.isgoing !== "boolean") return void res.status(400).send({ error: "Missing or incorrect parameters" });

        userService.setGoingState(req.user as User, body.isgoing, body.message);

        res.json({ message: "Success" });
    } catch {
        res.status(500).send({ error: "Server error" });
    }
});

apiRouter.post("/in", allowTrustedMembers, (req, res) => {
    const success = userService.letIn(req.user as User);

    res.send({ message: success ? "Success" : "Failed" });
});

apiRouter.post("/out", allowTrustedMembers, (req, res) => {
    const success = userService.letOut(req.user as User);

    res.send({ message: success ? "Success" : "Failed" });
});

apiRouter.post("/open", allowMembers, (req, res) => {
    spaceService.openSpace(req.user as User, false);

    res.send({ message: "Success" });
});

apiRouter.post("/close", allowMembers, (req, res) => {
    spaceService.closeSpace(req.user as User);
    userService.evictPeople();

    res.send({ message: "Success" });
});

// TODO: replace with new funds api below when hass and matrix are updated
apiRouter.get("/donations", async (req, res) => {
    /*  #swagger.parameters['fund'] = {
                in: 'query',
                description: 'Fund name to show donations for. By default shows the latest fund for costs',
                required: false,
                type: 'string'
        } */
    /*  #swagger.parameters['limit'] = {
                in: 'query',
                description: 'Limit of donations to show. By default shows all donations',
                required: false,
                type: 'number'
        } */

    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    if (limit !== undefined && (Number.isNaN(limit) || limit < 0)) return void res.status(400).send({ error: "Invalid limit" });

    const fund = fundsService.resolveCostsFund(req.query.fund as string | undefined);
    if (!fund) return void res.status(500).send({ error: "Costs fund is not found" });

    const donations = fundsService.getDonationsForFund(fund.id, true, true);
    res.json(await getFundDonationsSummary(fund, donations, limit));
});

apiRouter.get("/sponsors", (req, res) => {
    const sponsors = userService.getSponsors();
    res.json(
        sponsors.map(s => {
            return {
                userid: isFromMemberOrHass(req) ? s.userid : undefined,
                username: s.username,
                first_name: s.first_name,
                sponsorship: SponsorshipLevelToName.get(s.sponsorship as SponsorshipLevel),
            };
        })
    );
});

apiRouter.get("/climate", async (_, res) => {
    if (!botConfig.features.embassy) return void res.status(404).send({ error: "Embassy features are disabled" });

    const climate = await embassyService.getSpaceClimateCached();
    res.set("Cache-Control", "public, max-age=5");

    if (!climate) return void res.status(503).send({ error: "Climate data is unavailable" });

    // Without the private rooms the bot only shows in special chats
    res.json({ firstFloor: climate.firstFloor, secondFloor: climate.secondFloor });
});

apiRouter.get("/printers", async (_, res) => {
    if (!botConfig.features.embassy) return void res.status(404).send({ error: "Embassy features are disabled" });

    const printers = await embassyService.getPrintersSummaryCached();
    res.set("Cache-Control", "public, max-age=5").json(printers);
});

apiRouter.get("/usernames", allowSpecialEntities, (_, res) => {
    const users = userService.getUsers();

    res.json(users.filter(u => u.username).map(u => u.username));
});

apiRouter.get("/funds", allowSpecialEntities, (req, res) => {
    const status = req.query.status as string | undefined;

    switch (status) {
        case "open":
        case "closed":
        case "suspended": {
            return void res.json(fundsService.getFundsByStatus(status));
        }
        case "all":
        case undefined: {
            return void res.json(fundsService.getAllFunds());
        }
        default: {
            return void res.status(400).send({ error: "Invalid status" });
        }
    }
});

apiRouter.get("/funds/:id", allowSpecialEntities, async (req, res) => {
    if (Number.isNaN(Number(req.params.id))) return void res.status(400).send({ error: "Invalid fund id" });

    const fund = fundsService.getFundById(Number(req.params.id));

    if (!fund) return void res.status(404).send({ error: "Fund is not found" });

    const donations = fundsService.getDonationsForFund(fund.id, true, true);
    res.json(await getFundDonationsSummary(fund, donations));
});

apiRouter.post("/funds/:id/donations", allowSpecialEntities, async (req, res) => {
    /*  #swagger.parameters['id'] = {
                in: 'path',
                description: 'Fund id to add donation to',
                required: true,
                type: 'number'
        } */
    /*  #swagger.requestBody = {
                required: true,
                content: {
                    "application/json": {
                        schema: { $ref : '#/definitions/donation' }  
                    }
                }
            
        } */
    try {
        const body = req.body as
            | { username?: string; userId?: number; amount: number; currency?: string; accountant?: string; postChat?: string }
            | undefined;
        const fundId = Number(req.params.id);

        if (!body || (!body.username && !body.userId) || !body.amount)
            return void res.status(400).send({ error: "Missing body parameters" });
        if (Number.isNaN(fundId)) return void res.status(400).send({ error: "Invalid fund id" });

        const fund = fundsService.getFundById(fundId);

        if (!fund) return void res.status(400).send({ error: "Fund not found" });

        const identifier = body.userId ?? body.username;
        const user = identifier ? userService.getUser(identifier) : undefined;

        if (!user) return void res.status(400).send({ error: "User not found" });

        const accountant = body.accountant ? userService.getUser(body.accountant) : SERVICE_USERS.terminal;

        if (!accountant) return void res.status(400).send({ error: "Accountant user not found" });

        const donationResult = await fundsService.donate(fund.name, body.amount, body.currency ?? "AMD", user, accountant);
        const requestIp = getRequestIp(req) ?? "unknown";

        const alertMessage = `New donation added via API:\n- Donation ID: ${formatMonospaced(donationResult.donationId.toString())}\n- Fund: ${formatMonospaced(fund.name)}\n- Amount: ${formatMonospaced(donationResult.amount + " " + donationResult.currency)}\n- IP: ${requestIp} \n- User: ${userLink(user)} [${user.userid}]\n`;
        logger.info(alertMessage);
        bot.sendAlert(`🗳 ${alertMessage}`).catch(error =>
            logger.error(`Failed to send donation alert: ${(error as Error).message}`)
        );

        const bodyChatId = Number(body.postChat);
        const parsedChatId = Number.isNaN(bodyChatId)
            ? botConfig.chats[body.postChat as keyof typeof botConfig.chats]
            : bodyChatId;

        if (parsedChatId) {
            FundsController.sendGratitude(
                bot,
                {
                    message_id: 0,
                    from: {
                        id: SERVICE_USERS.terminal.userid,
                        is_bot: true,
                        username: "Terminal",
                        first_name: "Terminal",
                    },
                    chat: { id: parsedChatId, type: "group" },
                    date: Date.now(),
                },
                donationResult,
                user,
                fund.name
            ).catch(error => logger.error(`Failed to post donation message to chat: ${(error as Error).message}`));
        }

        res.json({ message: "Success" });
    } catch (error) {
        logger.error(`Failed to add donation: ${(error as Error).message}`);

        res.status(500).send({ error: "Server error" });
    }
});

export default apiRouter;

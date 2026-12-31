# Hacker Embassy Telegram Bot

[![Up](https://uptime.hackem.cc/api/badge/7/status)](https://uptime.hackem.cc/api/badge/7/status)
[![Ping](https://uptime.hackem.cc/api/badge/7/ping)](https://uptime.hackem.cc/api/badge/7/ping)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=hackerembassy_hackerembassy-tg-bot&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=hackerembassy_hackerembassy-tg-bot)
[![Bugs](https://sonarcloud.io/api/project_badges/measure?project=hackerembassy_hackerembassy-tg-bot&metric=bugs)](https://sonarcloud.io/summary/new_code?id=hackerembassy_hackerembassy-tg-bot)
[![Vulnerabilities](https://sonarcloud.io/api/project_badges/measure?project=hackerembassy_hackerembassy-tg-bot&metric=vulnerabilities)](https://sonarcloud.io/summary/new_code?id=hackerembassy_hackerembassy-tg-bot)
[![Code Smells](https://sonarcloud.io/api/project_badges/measure?project=hackerembassy_hackerembassy-tg-bot&metric=code_smells)](https://sonarcloud.io/summary/new_code?id=hackerembassy_hackerembassy-tg-bot)
[![Lines of Code](https://sonarcloud.io/api/project_badges/measure?project=hackerembassy_hackerembassy-tg-bot&metric=ncloc)](https://sonarcloud.io/summary/new_code?id=hackerembassy_hackerembassy-tg-bot)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=hackerembassy_hackerembassy-tg-bot&metric=coverage)](https://sonarcloud.io/summary/new_code?id=hackerembassy_hackerembassy-tg-bot)

A Telegram bot that runs the day-to-day of the Hacker Embassy hackerspace: attendance, funds, printers, doors, cameras, climate and more.

## Features

**Space and residents**

- Information about the space, its residents, location and how to donate
- Arrivals, departures and attendance, including automatic tracking via the Wi-Fi network
- Attendance stats with infographics
- Users and roles
- Birthday tracking with automatic greetings
- Shared shopping list
- Access to the space's wiki
- Events from Google Calendar

**Money**

- Donations, funds and financial reports, with fiat and crypto currency conversion
- Sponsorship tiers calculated from donation history
- Utility and internet bill reminders

**Hardware**

- Door lock control
- Security cameras
- 3D printer status: progress, time left, temperatures and material consumption
- Climate data for all floors and air conditioner control, including preheating before arrival
- Sounds and text-to-speech on the space speakers
- Waking up, shutting down and probing internal devices

**Chat and AI**

- Stable Diffusion (local), OpenAI and local LLMs via Ollama/Open WebUI, with selectable personas (GPT, GLaDOS, etc.)
- AI chat summarization and history squashing
- Topics and subscriptions for a DM newsletter
- Antispam in public chats, inline buttons, random cat and dog photos

**Integrations**

- HTTP API for the space website, Home Assistant and [SpaceAPI](https://spaceapi.io), with Swagger UI at `/swagger`
- MCP server at `/mcp`
- Translations: English, Russian, Armenian, Ukrainian and Esperanto

## Architecture

The code base builds two processes:

| Process     | Entry point      | Runs on                        | Role                                                                            |
| ----------- | ---------------- | ------------------------------ | ------------------------------------------------------------------------------- |
| Bot         | `src/bot.ts`     | Public server                  | Telegram bot and public HTTP API                                                |
| Embassy API | `src/embassy.ts` | Internal hardware in the space | Talks to internal systems: printers, routers, cameras, doorbells, sensors, etc. |

Data is stored in SQLite at `db/data.db`, or `dist/db/data.db` for a built bot run directly. To edit it manually, [DB Browser for SQLite](https://sqlitebrowser.org/) works well.

## Getting started

You need Node.js 26 (exact version in `.nvmrc`) and:

- a test bot token from [@BotFather](https://t.me/BotFather)
- your Telegram username and numeric user ID, to make you an admin

```bash
npm install
npm run init   # creates the database, your admin user and a .env file
npm run dev    # bot with auto-restart on changes
```

`npm run init` overwrites an existing `.env`.

The defaults in `config/default.json` point at the real bot and chats. Before starting a test bot, override them in `config/local.json` (Telegram group IDs are negative numbers):

```json
{
    "bot": {
        "name": "YourTestBot",
        "chats": {
            "main": -100,
            "horny": -100,
            "offtopic": -100,
            "test": -100,
            "key": -100,
            "alerts": -100
        },
        "moderatedChats": [],
        "features": { "reminders": false, "wednesday": false, "birthday": false, "dailydigest": false, "autodonuts": false }
    },
    "embassy-api": {
        "service": { "host": "http://localhost" }
    }
}
```

The `embassy-api.service.host` override lets the bot reach a locally running embassy API (`npm run dev-both`).

## Commands

| Command               | Description                              |
| --------------------- | ---------------------------------------- |
| `npm run dev`         | Bot only, watch mode                     |
| `npm run dev-service` | Embassy API only, watch mode             |
| `npm run dev-both`    | Both at once                             |
| `npm run test`        | Tests                                    |
| `npm run lint`        | ESLint                                   |
| `npm run typecheck`   | TypeScript check                         |
| `npm run migrations`  | Generate migrations after schema changes |

Migrations are applied automatically only when a database is created. To update an existing `db/data.db`, run `npx drizzle-kit migrate`.

## Production

Directly:

```bash
npm run build
npm run start           # bot
npm run start-service   # embassy API
```

`npm run build` copies `db/` into `dist/db/` only if `dist/db/data.db` does not exist yet.

With Docker (bot only):

```bash
docker compose build bot
docker compose up
```

Compose passes only the variables listed in `docker-compose.yml` into the container (with `BOTDEBUG=true`), taking their values from your shell or `.env`. Add any others you need there. The database lives in the `hackerembassy-tg-bot-db` volume.

The embassy API has its own [deployment guide](deploy/embassy-api/README.md).

## Configuration

- **Environment variables**: secrets and tokens, all described in [.env.example](.env.example). For development, put them into `.env` in the root folder.
- **Config files**: defaults are in `config/default.json`; override them in `config/local.json`. See `config/schema.d.ts` for types. Ports are set by `api.port` (bot) and `embassy-api.service.port`. Hackerspace-specific features can be turned off in the `bot.features` section.
- The **Open WebUI timeout** setting `neural.openwebui.idleTimeoutMs` defaults to `180000` (three minutes). It restarts on streamed answer, reasoning, or tool-call tokens and pauses while the bot is sending text to Telegram. Requests without a stream use the same setting as a total deadline.
- **Translations**: put `translation.local.yaml` next to the default `translation.yaml` in `resources/locales`; it takes priority.
- **SpaceAPI**: create `config/spaceapi.local.json` to replace the default `config/spaceapi.json`.

## Project layout

| Path                  | Contents                                          |
| --------------------- | ------------------------------------------------- |
| `src/bot/core`        | Bot core, including `HackerEmbassyBot`            |
| `src/bot/controllers` | User command handlers                             |
| `src/bot/instance.ts` | Bot singleton initialization                      |
| `src/bot/setup.ts`    | Registers controllers, events and menus           |
| `src/bot/cron.ts`     | Scheduled actions                                 |
| `src/api`             | HTTP APIs of the bot and the embassy service      |
| `src/data`            | Database client, schema, migrations, repositories |
| `src/services`        | Domain logic, hardware, external and AI services  |
| `src/utils`           | Common utilities                                  |
| `resources`           | Locales, pictures, texts and other assets         |
| `deploy`              | Deployment files                                  |
| `scripts`             | Development scripts                               |

## User roles

| Role       | Description                                             |
| ---------- | ------------------------------------------------------- |
| admin      | Manages users                                           |
| accountant | Manages donations and fees                              |
| member     | Resident of the space, can open and close it            |
| trusted    | Guest who has gained a resident's trust                 |
| service    | Special accounts, like anon, safe etc.                  |
| restricted | Restricted user, set by `/restrict` or antispam         |
| default    | Regular guest, presence in the database is not required |

## Help

Questions? Open a GitHub issue or ask in [@hacker_embassy](https://t.me/hacker_embassy).

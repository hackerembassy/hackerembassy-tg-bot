import config from "config";
import memoize from "memoizee";
import { RequestInit } from "node-fetch";

import { EmbassyApiConfig, PrintersConfig } from "@config";
import { Device, User } from "@data/models";
import { fetchWithTimeout, successOrThrow } from "@utils/network";
import { anyItemIsInList, filterFulfilled } from "@utils/filters";

import { AvailableConditioner, ConditionerActions, ConditionerStatus, SpaceClimate } from "./hass";
import { PrinterStatusResult } from "./printer3d";
import { UnlockMethod } from "./door";
import { signRequest } from "./signature";
import logger from "../common/logger";

const embassyApiConfig = config.get<EmbassyApiConfig>("embassy-api");
const printersConfig = config.get<PrintersConfig>("printers");

export const EmbassyBase = `${embassyApiConfig.service.host}:${embassyApiConfig.service.port}`;
export const EmbassyBaseIP = `http://${embassyApiConfig.service.ip}:${embassyApiConfig.service.port}`;
export const EmbassyBaseLocalDns = `http://${embassyApiConfig.service.localdns}:${embassyApiConfig.service.port}`;
export const EmbassyLinkMacUrl = `${EmbassyBaseLocalDns}/devices/linkmac`;
// Cached hardware reads hit the embassy at most once per this window, however many callers ask
export const EMBASSY_CACHE_TIME = 5000;

export type PrinterSummary = {
    name: string;
    state: string;
    filename?: Nullable<string>;
    progress?: number;
    printDuration?: number;
    extruderTemperature?: number;
    bedTemperature?: number;
};

export enum DeviceCheckingMethod {
    OpenWRT = "openwrt",
    Unifi = "unifi",
    Keenetic = "keenetic",
    Prometheus = "prometheus",
}

type PrometheusResponse = {
    status: "success" | "error";
    data: {
        resultType: string;
        result: Array<{
            metric: {
                __name__: string;
                bssid: string;
                channel: string;
                encryption: string;
                frequency: string;
                instance: string;
                job: string;
                ssid: string;
                mac?: string; // Only for dawn_station_signal_dbm
                station?: string; // Only for hostapd_station_flag_assoc
                vif: string;
            };
            value: [number, string];
        }>;
    };
};

// Device, printer and camera names
const SAFE_PATH_SEGMENT = /^\w[\w-]*(\.[\w-]+)*$/;

function pathSegment(name: string): string {
    if (!SAFE_PATH_SEGMENT.test(name)) throw new Error(`Invalid name in embassy request: ${name}`);

    return name;
}

class EmbassyService {
    // Cached, never reject: failures resolve to null/offline so they're cached too and an outage doesn't cause a request storm
    readonly getSpaceClimateCached = memoize(
        () =>
            this.getSpaceClimate().catch((error: unknown) => {
                logger.error(error);
                return null;
            }),
        { maxAge: EMBASSY_CACHE_TIME, promise: true }
    );

    readonly getPrintersSummaryCached = memoize(() => this.getPrintersSummary(), {
        maxAge: EMBASSY_CACHE_TIME,
        promise: true,
    });

    // Public

    // Status of every configured printer, without hosts or images
    async getPrintersSummary(): Promise<PrinterSummary[]> {
        const names = Object.keys(printersConfig);
        const results = await Promise.allSettled(names.map(name => this.getPrinterStatus(name)));

        return results.map((result, i) => {
            if (result.status === "rejected" || result.value.status.error) return { name: names[i], state: "offline" };

            const { print_stats, display_status, extruder, heater_bed } = result.value.status;

            return {
                name: names[i],
                state: print_stats.state,
                filename: print_stats.filename || null,
                progress: Math.round(display_status.progress * 100),
                printDuration: Math.round(print_stats.total_duration),
                extruderTemperature: extruder.temperature,
                bedTemperature: heater_bed.temperature,
            };
        });
    }

    async unlockDoorFor(opener: User) {
        const response = await this.requestToEmbassy(
            `/space/unlock`,
            "POST",
            { from: opener.username ?? opener.userid, method: UnlockMethod.HTTP },
            20000
        );

        if (!response.ok)
            throw new Error("Unlock request to space failed", {
                cause: response.statusText,
            });

        logger.info(`${opener.username}[${opener.userid}] opened the door`);
    }

    async getAllCameras() {
        const camNames = Object.keys(embassyApiConfig.cams);
        const camResponses = await Promise.allSettled(camNames.map(name => this.requestToEmbassy(`/cameras/${name}`)));

        const images: ArrayBuffer[] = await Promise.all(
            filterFulfilled(camResponses)
                .filter(result => result.value.ok)
                .map(result => result.value.arrayBuffer())
        );

        return images;
    }
    async getPrinterStatus(printername: string) {
        const response = await this.requestToEmbassy(`/printers/${pathSegment(printername)}`);

        return response.json() as Promise<PrinterStatusResult>;
    }
    async getSounds() {
        const response = await this.requestToEmbassy(`/speaker/sounds`);
        const { sounds } = (await response.json()) as { sounds: string[] };

        return sounds;
    }

    playSound(linkOrName: string) {
        // TODO move to hass
        const link = linkOrName.startsWith("http") ? linkOrName : `${EmbassyBaseLocalDns}/${linkOrName}.mp3`;

        return this.requestToEmbassy(`/speaker/play`, "POST", { link }).then(successOrThrow);
    }

    async getSpaceClimate() {
        const response = await this.requestToEmbassy(`/climate`, "GET", null, 4000);

        if (!response.ok) throw new Error("Failed to get climate data, status: " + response.status);

        return response.json() as Promise<SpaceClimate>;
    }

    async getConditionerStatus(name: string) {
        const response = await this.requestToEmbassy(`/climate/conditioners/${pathSegment(name)}/${ConditionerActions.STATE}`);

        return response.json() as Promise<ConditionerStatus>;
    }

    async pingDevice(deviceName: string) {
        const response = await this.requestToEmbassy(`/devices/${pathSegment(deviceName)}/ping`, "POST");

        if (!response.ok) throw new Error("Failed to ping device, status: " + response.status);

        return response.json() as Promise<{
            alive: boolean;
            output: string;
            time: number;
        }>;
    }

    shutdownDevice(deviceName: string) {
        return this.requestToEmbassy(`/devices/${pathSegment(deviceName)}/shutdown`, "POST").then(successOrThrow);
    }

    ledMatrix(message: string) {
        return this.requestToEmbassy(`/space/led-matrix`, "POST", { message }, 30000).then(successOrThrow);
    }

    clearScreen() {
        return this.requestToEmbassy(`/screen/close_popup`, "POST").then(successOrThrow);
    }

    showScreen(html: string) {
        return this.requestToEmbassy(`/screen/popup`, "POST", { html }, 30000).then(successOrThrow);
    }

    doorbell() {
        return this.requestToEmbassy("/space/doorbell").then(successOrThrow);
    }

    wakeDevice(deviceName: string) {
        return this.requestToEmbassy(`/devices/${pathSegment(deviceName)}/wake`, "POST").then(successOrThrow);
    }

    controlConditioner(name: AvailableConditioner, action: ConditionerActions, body: unknown) {
        return this.requestToEmbassy(`/climate/conditioners/${pathSegment(name)}/${action}`, "POST", body).then(successOrThrow);
    }

    tts(text: string) {
        return this.requestToEmbassy(`/speaker/tts`, "POST", { text }, 30000).then(successOrThrow);
    }

    stopMedia() {
        return this.requestToEmbassy(`/speaker/stop`, "POST").then(successOrThrow);
    }

    async getWebcamImage(camName: string) {
        const response = await (await this.requestToEmbassy(`/cameras/${pathSegment(camName)}`)).arrayBuffer();

        return Buffer.from(response);
    }

    async img2img(positive_prompt: string, negative_prompt: string, imageBase64: string) {
        const response = await this.requestToEmbassy("/neural/sd/img2img", "POST", {
            prompt: positive_prompt,
            negative_prompt,
            image: imageBase64,
        });
        const body = (await response.json()) as { image: string };

        return Buffer.from(body.image, "base64");
    }

    async txt2img(positive_prompt: string, negative_prompt: string) {
        const response = await this.requestToEmbassy("/neural/sd/txt2img", "POST", { prompt: positive_prompt, negative_prompt });
        const body = (await response.json()) as { image: string };

        return Buffer.from(body.image, "base64");
    }

    async ollama(prompt: string) {
        const response = await this.requestToEmbassy("/neural/ollama/generate", "POST", { prompt }, 90000);
        const data = (await response.json()) as { response: string };

        return data.response;
    }

    async isAnyDeviceInside(requestedDevices: Device[]) {
        const insideDevices = await this.fetchMacsInside();

        return requestedDevices.some(device => insideDevices.includes(device.mac));
    }

    public async fetchMacsInside() {
        const primaryMethod = embassyApiConfig.spacenetwork.deviceCheckingMethod.primary as DeviceCheckingMethod;
        const secondaryMethod = embassyApiConfig.spacenetwork.deviceCheckingMethod.secondary as DeviceCheckingMethod | undefined;

        const [primaryResponse, secondaryResponse] = (await Promise.allSettled([
            this.deviceRequest(primaryMethod),
            secondaryMethod ? this.deviceRequest(secondaryMethod) : Promise.resolve(),
        ])) as PromiseSettledResult<string[]>[];

        const devicesList = [
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            ...(primaryResponse.status === "fulfilled" && primaryResponse.value ? primaryResponse.value : []),
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            ...(secondaryResponse.status === "fulfilled" && secondaryResponse.value ? secondaryResponse.value : []),
        ];

        return devicesList.map((device: string) => device.toLowerCase());
    }

    // Private

    private readonly unlockKey = process.env["UNLOCKKEY"];

    private isMacInside(mac: string, devices: string[]): boolean {
        return anyItemIsInList(mac.split(","), devices);
    }

    private async getDevicesFromPrometheus() {
        const response = await fetchWithTimeout(
            `${embassyApiConfig.spacenetwork.prometheusorigin}/api/v1/query?query=dawn_station_signal_dbm%20or%20hostapd_station_flag_assoc%20or%20wifi_station_signal_dbm%20or%20aruba_iap_client_uptime_ticks`
        );

        if (!response.ok) throw new Error(`Prometheus query failed with status ${response.status}`);

        const json = (await response.json()) as PrometheusResponse;

        if (json.status !== "success") throw new Error(`Prometheus query failed`);

        return json.data.result.map(result => result.metric.mac ?? result.metric.station).filter(Boolean);
    }

    private async deviceRequest(method: DeviceCheckingMethod) {
        if (method === DeviceCheckingMethod.Prometheus) {
            return this.getDevicesFromPrometheus();
        }

        const embassyRequest = await this.requestToEmbassy(`/devices/inside?method=${method}`, "GET", undefined, 50000);

        if (!embassyRequest.ok) throw new Error(`Embassy request failed with status ${embassyRequest.status}`);

        return embassyRequest.json();
    }

    private async requestToEmbassy(endpoint: string, method: "GET" | "POST" = "GET", body?: unknown, timeout: number = 15000) {
        const url = `${EmbassyBase}${endpoint}`;
        const payload = body ? JSON.stringify(body) : "{}";
        const { pathname, search } = new URL(url);
        const authorization = this.unlockKey
            ? signRequest(this.unlockKey, { method, path: pathname + search, body: payload })
            : undefined;

        const options = {
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                authorization,
            },
            method,
            timeout,
        } as RequestInit;

        if (method === "POST") options.body = payload;

        return await fetchWithTimeout(url, options);
    }
}

export default new EmbassyService();

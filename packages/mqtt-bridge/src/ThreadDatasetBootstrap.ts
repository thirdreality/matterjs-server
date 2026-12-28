/**
 * @license
 * Copyright 2026 ThirdReality
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MatterController } from "@matter-server/ws-controller";
import { ConfigStorage, registerThreadCredentialsFromHex } from "@matter-server/ws-controller";
import { Logger } from "@matter/main";

const logger = Logger.get("ThreadDatasetBootstrap");

/** otbr-agent's REST listener port. */
const DEFAULT_REST_PORT = 8081;
const LOCAL_OTBR_HOST = "127.0.0.1";
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_RETRY_MS = 3_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 3_000;

/**
 * The controller surface this bootstrap needs. Kept structural and optional so the MQTT bridge
 * (and its tests) can run without a full controller.
 */
export interface ThreadDatasetBootstrapController {
    credentials?: MatterController["credentials"];
    borderRouters?: MatterController["borderRouters"];
    threadDiagnostics?: MatterController["threadDiagnostics"];
}

export interface ThreadDatasetBootstrapOptions {
    config: ConfigStorage;
    controller?: ThreadDatasetBootstrapController;
    /** Extra OTBR REST base URLs tried before the local and discovered endpoints (tests, remote OTBR). */
    otbrUrls?: readonly string[];
    /** How many collection rounds to run before giving up. Default 5. */
    attempts?: number;
    /** Delay between collection rounds. Default 3 s. */
    retryMs?: number;
    /** Per-request timeout. Default 3 s. */
    requestTimeoutMs?: number;
    /** Invoked after the dataset was stored, so the caller can publish its masked state. */
    onStored?: () => void;
}

/**
 * Store the OTBR's active Thread dataset as the default commissioning credential when none is
 * stored yet.
 *
 * Matter.js has no automatic Thread credential bootstrap. Instead of touching the upstream
 * controller (whose files must stay close to upstream for upgrades), the MQTT bridge — our own
 * channel — reads `/node/dataset/active` itself and writes the result through the public
 * ConfigStorage API. It tries the local OTBR and the addresses of the Border Routers the controller
 * discovered. A stored dataset is never replaced, and the raw dataset is never logged.
 *
 * @returns true when the dataset was stored as the default commissioning entry.
 */
export async function bootstrapThreadDatasetFromOtbr(opts: ThreadDatasetBootstrapOptions): Promise<boolean> {
    const attempts = Math.max(1, opts.attempts ?? DEFAULT_ATTEMPTS);
    const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS;
    const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        if (hasStoredDataset(opts.config)) return false;

        for (const baseUrl of candidateUrls(opts)) {
            const dataset = await fetchActiveDataset(baseUrl, requestTimeoutMs);
            if (dataset === undefined) continue;

            // A WebSocket or MQTT credential command may have stored one while the request ran.
            if (hasStoredDataset(opts.config)) return false;

            await opts.config.setThreadCredentials(ConfigStorage.DEFAULT_CREDENTIAL_ID, dataset);
            const credentials = opts.controller?.credentials;
            if (credentials !== undefined) {
                registerThreadCredentialsFromHex(credentials, dataset, `otbr-rest:${baseUrl}`);
            }
            logger.info(`Stored the OTBR Thread dataset from ${baseUrl} as the default commissioning credentials`);
            opts.onStored?.();
            return true;
        }

        if (attempt < attempts) await delay(retryMs);
    }

    logger.debug(
        `No OTBR Thread dataset was available after ${attempts} attempt(s); leaving the commissioning credentials unchanged`,
    );
    return false;
}

function hasStoredDataset(config: ConfigStorage): boolean {
    const dataset = config.getThreadCredentials(ConfigStorage.DEFAULT_CREDENTIAL_ID)?.dataset;
    return dataset !== undefined && dataset !== "";
}

/** Local OTBR first, then the addresses of the Border Routers the controller discovered. */
function candidateUrls(opts: ThreadDatasetBootstrapOptions): string[] {
    const restPort = opts.controller?.threadDiagnostics?.restProbePort ?? DEFAULT_REST_PORT;
    const urls = new Set<string>();
    for (const url of opts.otbrUrls ?? []) urls.add(stripTrailingSlashes(url));
    urls.add(`http://${LOCAL_OTBR_HOST}:${restPort}`);

    for (const borderRouter of opts.controller?.borderRouters?.list() ?? []) {
        for (const address of borderRouter.addresses) {
            if (isLinkLocal(address)) continue;
            urls.add(`http://${urlHost(address)}:${restPort}`);
        }
    }
    return [...urls];
}

/** GET the active operational dataset as TLV hex; undefined when absent, malformed or unreachable. */
async function fetchActiveDataset(baseUrl: string, timeoutMs: number): Promise<string | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(`${baseUrl}/node/dataset/active`, {
            headers: { Accept: "text/plain" },
            signal: controller.signal,
        });
        if (response.status === 204) return undefined;
        if (!response.ok) return undefined;

        const hex = (await response.text()).trim();
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return undefined;
        return hex;
    } catch (error) {
        logger.debug(`OTBR REST dataset fetch from ${baseUrl} failed: ${error}`);
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}

function isLinkLocal(address: string): boolean {
    const lower = address.toLowerCase();
    return lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb");
}

function urlHost(address: string): string {
    const bare = address.replace(/^\[|\]$/g, "");
    return bare.includes(":") ? `[${bare}]` : bare;
}

function stripTrailingSlashes(url: string): string {
    return url.replace(/\/+$/, "");
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

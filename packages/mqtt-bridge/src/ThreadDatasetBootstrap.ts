/**
 * @license
 * Copyright 2026 ThirdReality
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MatterController } from "@matter-server/ws-controller";
import { ConfigStorage, registerThreadCredentialsFromHex } from "@matter-server/ws-controller";
import { Bytes, Logger } from "@matter/main";
import { OperationalDataset } from "@matter/main/protocol";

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
        if (hasStoredDataset(opts.config)) {
            logger.debug("A Thread dataset is already stored; skipping the OTBR REST bootstrap");
            return false;
        }

        const urls = candidateUrls(opts);
        logger.debug(`Thread dataset bootstrap attempt ${attempt}/${attempts} with ${urls.length} candidate(s)`);

        for (const baseUrl of urls) {
            const url = URL.parse(baseUrl);
            const endpoint = url?.protocol === "http:" || url?.protocol === "https:" ? url.origin : "unknown endpoint";
            const dataset = await fetchActiveDataset(baseUrl, endpoint, requestTimeoutMs);
            if (dataset === undefined) continue;

            // A WebSocket or MQTT credential command may have stored one while the request ran.
            if (hasStoredDataset(opts.config)) {
                logger.info(
                    `Discarding the OTBR Thread dataset from ${endpoint}: a dataset was stored while it was being fetched`,
                );
                return false;
            }

            logger.info(`Thread dataset received from ${endpoint}: ${describeDataset(dataset)}`);
            await opts.config.setThreadCredentials(ConfigStorage.DEFAULT_CREDENTIAL_ID, dataset);
            logger.info(
                "Stored the Thread dataset as the default commissioning credentials and synced it to the Matter server (thread_credentials_set=true)",
            );

            const credentials = opts.controller?.credentials;
            if (credentials !== undefined) {
                registerThreadCredentialsFromHex(credentials, dataset, `otbr-rest:${endpoint}`);
            } else {
                logger.debug(
                    "No controller Thread credential registry available; the dataset is stored for commissioning only",
                );
            }

            opts.onStored?.();
            return true;
        }

        if (attempt < attempts) await delay(retryMs);
    }

    logger.info(
        `No OTBR Thread dataset was available after ${attempts} attempt(s); leaving the commissioning credentials unchanged`,
    );
    return false;
}

/** Public, non-secret dataset fields for the log (never the network key or PSKc). */
function describeDataset(dataset: string): string {
    try {
        const ds = OperationalDataset.decode(dataset);
        const fields = new Array<string>();
        if (ds.networkName !== undefined) fields.push(`network="${ds.networkName}"`);
        if (ds.extPanId !== undefined) fields.push(`xp=${Bytes.toHex(ds.extPanId).toUpperCase()}`);
        if (ds.channel !== undefined) fields.push(`ch=${ds.channel}`);
        if (ds.panId !== undefined) fields.push(`panId=0x${ds.panId.toString(16).padStart(4, "0").toUpperCase()}`);
        if (ds.activeTimestamp !== undefined) fields.push(`activeTs=${Bytes.toHex(ds.activeTimestamp).toUpperCase()}`);
        return fields.length > 0 ? fields.join(", ") : "no public fields";
    } catch {
        return "unparseable dataset";
    }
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
async function fetchActiveDataset(baseUrl: string, endpoint: string, timeoutMs: number): Promise<string | undefined> {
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
    } catch {
        logger.debug(`OTBR REST dataset fetch from ${endpoint} ${controller.signal.aborted ? "timed out" : "failed"}`);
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

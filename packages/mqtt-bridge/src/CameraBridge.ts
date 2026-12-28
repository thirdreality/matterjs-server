/**
 * @license
 * Copyright 2026 ThirdReality
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    iceCandidateSends,
    parseCapabilitiesArgs,
    parseIceCandidatesArgs,
    parseSnapshotArgs,
    parseStartStreamArgs,
    parseStopStreamArgs,
    ServerError,
    StartingSessionSignalling,
    toBigIntAwareJson,
    toWireCapabilities,
    toWireSnapshotResult,
    toWireStartStreamResult,
    unknownClientSessionKey,
    type CameraSessionEnded,
    type ControllerCommandHandler,
    type MatterController,
    type WebRtcCallbackData,
} from "@matter-server/ws-controller";
import { Logger, NodeId, ObserverGroup } from "@matter/main";
import { EndpointNumber } from "@matter/main/types";
import type { BridgeCommandResponse } from "./BridgeCommands.js";

const logger = Logger.get("CameraBridge");

/** MQTT camera client owners are namespaced so they cannot collide with WebSocket connection owners. */
const OWNER_PREFIX = "mqtt-camera:";
const MAX_DEDUP_ENTRIES = 128;

export interface CameraBridgeOptions {
    commandHandler: ControllerCommandHandler;
    controller: MatterController;
    /** Non-retained publish to `<prefix>/bridge/event/camera/<client>`. */
    publishEvent: (client: string, payload: string) => void;
}

export interface CameraBridgeResult {
    response: BridgeCommandResponse;
    /** Runs right after the response was published (start_stream releases held events and queued candidates). */
    afterResponse?: () => void;
}

interface ClientState {
    starting: StartingSessionSignalling;
    /** start_stream dedup by transaction, keeping the raw payload to detect reuse with different arguments. */
    dedup: Map<string, { payload: string; promise: Promise<CameraBridgeResult> }>;
}

function withTransaction(response: BridgeCommandResponse, transaction: unknown): BridgeCommandResponse {
    if (transaction !== undefined) {
        response.transaction = transaction;
    }
    return response;
}

function ownerIdOf(client: string): string {
    return OWNER_PREFIX + client;
}

function clientOfOwner(ownerId: string): string | undefined {
    return ownerId.startsWith(OWNER_PREFIX) ? ownerId.slice(OWNER_PREFIX.length) : undefined;
}

export class CameraBridge {
    readonly #commandHandler: ControllerCommandHandler;
    readonly #controller: MatterController;
    readonly #publishEvent: (client: string, payload: string) => void;
    readonly #observers = new ObserverGroup();
    readonly #clients = new Map<string, ClientState>();
    readonly #iceOrder = new Map<string, Promise<void>>();
    #cameraObserved = false;

    constructor(options: CameraBridgeOptions) {
        this.#commandHandler = options.commandHandler;
        this.#controller = options.controller;
        this.#publishEvent = options.publishEvent;
    }

    start(): void {
        const callbacks = this.#commandHandler.events?.webRtcCallback;
        if (callbacks !== undefined) {
            this.#observers.on(callbacks, data => this.#onWebRtcCallback(data));
        }
    }

    async close(): Promise<void> {
        this.#observers.close();
        await this.#releaseAll();
    }

    /** Release every session owned by an MQTT camera client (bridge shutdown or broker reconnect). */
    async releaseAll(): Promise<void> {
        await this.#releaseAll();
    }

    /** The page's MQTT connection ended (Last Will or explicit offline): release its sessions. */
    async handleOffline(client: string): Promise<void> {
        const state = this.#clients.get(client);
        if (state === undefined) return;
        this.#clients.delete(client);
        logger.info(`MQTT camera client "${client}" offline; releasing its sessions`);
        await this.#releaseClient(client);
    }

    async handleRequest(command: string, payload: string): Promise<CameraBridgeResult> {
        const match = /^camera\/([^/+#]+)\/([^/+#]+)$/.exec(command);
        if (match === undefined) {
            return { response: { status: "error", error: `unknown command "${command}"` } };
        }
        const [, client, action] = match;

        let args: Record<string, unknown>;
        try {
            const parsed: unknown = payload.trim().length > 0 ? JSON.parse(payload) : {};
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                throw new Error("payload must be a JSON object");
            }
            args = parsed as Record<string, unknown>;
        } catch (error) {
            return { response: { status: "error", error: error instanceof Error ? error.message : String(error) } };
        }

        const transaction = args.transaction;
        if (typeof transaction !== "string" || transaction.length === 0) {
            return { response: { status: "error", error: "Camera requests require a non-empty transaction string" } };
        }
        const fields = { ...args };
        delete fields.transaction;
        const state = this.#clientState(client);

        if (action === "start_stream") {
            return this.#startStreamWithDedup(client, state, fields, payload, transaction);
        }

        try {
            const data = await this.#dispatch(client, state, action, fields);
            return { response: { status: "ok", transaction, data } };
        } catch (error) {
            return { response: this.#errorResponse(action, transaction, error) };
        }
    }

    async #dispatch(
        client: string,
        state: ClientState,
        action: string,
        fields: Record<string, unknown>,
    ): Promise<unknown> {
        const camera = this.#ensureCamera();
        switch (action) {
            case "get_capabilities": {
                const { nodeId, endpointId } = parseCapabilitiesArgs(fields);
                return toWireCapabilities(await camera.getCapabilities(nodeId, endpointId));
            }
            case "snapshot": {
                const parsed = parseSnapshotArgs(fields);
                return toWireSnapshotResult(await camera.snapshot(parsed));
            }
            case "provide_ice_candidates": {
                return this.#provideIceCandidates(client, state, fields);
            }
            case "stop_stream": {
                const { nodeId, endpointId, session } = parseStopStreamArgs(fields);
                const ownerId = ownerIdOf(client);
                const ended =
                    "webRtcSessionId" in session
                        ? await camera.stopStream(nodeId, endpointId, session.webRtcSessionId, ownerId)
                        : await camera.stopStreamByClientKey(nodeId, endpointId, ownerId, session.clientSessionKey);
                return { ended };
            }
            default:
                throw new Error(`unknown camera command "${action}"`);
        }
    }

    #startStreamWithDedup(
        client: string,
        state: ClientState,
        fields: Record<string, unknown>,
        payload: string,
        transaction: string,
    ): Promise<CameraBridgeResult> {
        const existing = state.dedup.get(transaction);
        if (existing !== undefined) {
            if (existing.payload !== payload) {
                return Promise.resolve({
                    response: {
                        status: "error",
                        transaction,
                        error: `transaction "${transaction}" was already used with different arguments`,
                    },
                });
            }
            return existing.promise;
        }
        const promise = this.#startStream(client, state, fields, transaction);
        state.dedup.set(transaction, { payload, promise });
        if (state.dedup.size > MAX_DEDUP_ENTRIES) {
            const oldest = state.dedup.keys().next().value;
            if (oldest !== undefined) state.dedup.delete(oldest);
        }
        return promise;
    }

    async #startStream(
        client: string,
        state: ClientState,
        fields: Record<string, unknown>,
        transaction: string,
    ): Promise<CameraBridgeResult> {
        try {
            const parsed = parseStartStreamArgs(fields);
            const camera = this.#ensureCamera();
            const ownerId = ownerIdOf(client);
            const starting = state.starting.begin(parsed.nodeId, parsed.endpointId, parsed.clientSessionKey);
            try {
                const result = await camera.startStream({
                    ...parsed,
                    connectionId: ownerId,
                    sessionEstablishing: webRtcSessionId => starting.established(webRtcSessionId),
                });
                const data = toWireStartStreamResult(result);
                let released = false;
                const afterResponse = () => {
                    if (released) return;
                    released = true;
                    starting.release(
                        fields => this.#provide(parsed.nodeId, parsed.endpointId, fields),
                        key =>
                            this.#controller.cameraStreamsIfCreated?.clientSessionId(
                                parsed.nodeId,
                                parsed.endpointId,
                                ownerId,
                                key,
                            ),
                    );
                };
                return { response: { status: "ok", transaction, data }, afterResponse };
            } catch (error) {
                starting.drop();
                throw error;
            }
        } catch (error) {
            return { response: this.#errorResponse("start_stream", transaction, error) };
        }
    }

    async #provideIceCandidates(client: string, state: ClientState, fields: Record<string, unknown>): Promise<null> {
        const { nodeId, endpointId, session, candidates, fieldsFor } = parseIceCandidatesArgs(fields);
        const ownerId = ownerIdOf(client);
        const provideAll = async (webRtcSessionId: number, throwIfRenamed: () => void) => {
            let failure: { error: unknown } | undefined;
            for (const send of iceCandidateSends(candidates, candidate => candidate)) {
                try {
                    throwIfRenamed();
                    await this.#provide(nodeId, endpointId, fieldsFor(webRtcSessionId, send));
                } catch (error) {
                    failure ??= { error };
                }
            }
            if (failure !== undefined) throw failure.error;
        };
        if ("webRtcSessionId" in session) {
            await this.#inSessionOrder(nodeId, endpointId, session.webRtcSessionId, () =>
                provideAll(session.webRtcSessionId, () => {}),
            );
            return null;
        }
        const { clientSessionKey } = session;
        const queued = state.starting.queueCandidates(nodeId, endpointId, clientSessionKey, candidates, fieldsFor);
        if (queued !== undefined) {
            await queued;
            return null;
        }
        const trackedSessionId = (key: string) =>
            this.#controller.cameraStreamsIfCreated?.clientSessionId(nodeId, endpointId, ownerId, key);
        const webRtcSessionId = trackedSessionId(clientSessionKey);
        if (webRtcSessionId === undefined) throw unknownClientSessionKey(clientSessionKey, nodeId, endpointId);
        await this.#inSessionOrder(nodeId, endpointId, webRtcSessionId, () =>
            provideAll(webRtcSessionId, () => {
                if (trackedSessionId(clientSessionKey) !== webRtcSessionId) {
                    throw unknownClientSessionKey(clientSessionKey, nodeId, endpointId);
                }
            }),
        );
        return null;
    }

    #provide(nodeId: NodeId, endpointId: EndpointNumber, fields: Record<string, unknown>): Promise<void> {
        return this.#commandHandler.invokeWebRtcSignallingCommand({
            nodeId,
            endpointId,
            commandName: "ProvideIceCandidates",
            fields,
        });
    }

    async #inSessionOrder(
        nodeId: NodeId,
        endpointId: EndpointNumber,
        webRtcSessionId: number,
        send: () => Promise<void>,
    ): Promise<void> {
        const key = `${nodeId}/${endpointId}/${webRtcSessionId}`;
        const previous = this.#iceOrder.get(key);
        const current = (async () => {
            await previous?.catch(() => {});
            await send();
        })();
        this.#iceOrder.set(key, current);
        try {
            await current;
        } finally {
            if (this.#iceOrder.get(key) === current) this.#iceOrder.delete(key);
        }
    }

    #onWebRtcCallback(data: WebRtcCallbackData): void {
        try {
            const nodeId = NodeId(data.node_id);
            const endpointId = EndpointNumber(data.endpoint_id);
            const owner = this.#controller.cameraStreamsIfCreated?.signallingOwner(
                nodeId,
                endpointId,
                data.webrtc_session_id,
            );
            if (owner !== undefined) {
                const client = clientOfOwner(owner.connectionId);
                if (client === undefined) return;
                const routed =
                    owner.clientSessionKey === undefined
                        ? data
                        : { ...data, client_session_key: owner.clientSessionKey };
                this.#publishForClient(
                    client,
                    { event: "webrtc_callback", data: routed },
                    nodeId,
                    endpointId,
                    data.webrtc_session_id,
                );
                return;
            }
            for (const client of this.#clients.keys()) {
                this.#publishForClient(
                    client,
                    { event: "webrtc_callback", data },
                    nodeId,
                    endpointId,
                    data.webrtc_session_id,
                );
            }
        } catch (error) {
            logger.warn("Failed to route WebRTC callback to MQTT:", error);
        }
    }

    #onSessionEnded(ended: CameraSessionEnded): void {
        try {
            if (ended.cause === "released") return;
            const clients = new Array<string>();
            if (ended.ownerId !== undefined) {
                if (ended.requestedBy === ended.ownerId) return;
                const client = clientOfOwner(ended.ownerId);
                if (client === undefined) return;
                clients.push(client);
            } else {
                clients.push(...this.#clients.keys());
            }
            const data = {
                node_id: ended.nodeId,
                endpoint_id: ended.endpointId,
                webrtc_session_id: ended.webRtcSessionId,
                cause: ended.cause,
                ...(ended.reason === undefined ? {} : { reason: ended.reason }),
                ...(ended.clientSessionKey === undefined ? {} : { client_session_key: ended.clientSessionKey }),
            };
            for (const client of clients) {
                this.#publishForClient(
                    client,
                    { event: "camera_session_ended", data },
                    ended.nodeId,
                    ended.endpointId,
                    ended.webRtcSessionId,
                );
            }
        } catch (error) {
            logger.warn("Failed to route camera session end to MQTT:", error);
        }
    }

    #publishForClient(
        client: string,
        event: { event: string; data: unknown },
        nodeId: NodeId,
        endpointId: EndpointNumber,
        webRtcSessionId: number,
    ): void {
        const state = this.#clients.get(client);
        if (state === undefined) return;
        const send = () => {
            try {
                this.#publishEvent(client, toBigIntAwareJson(event));
            } catch (error) {
                logger.warn(`Failed to publish camera event to MQTT client "${client}":`, error);
            }
        };
        if (!state.starting.hold(nodeId, endpointId, webRtcSessionId, send)) send();
    }

    #clientState(client: string): ClientState {
        let state = this.#clients.get(client);
        if (state === undefined) {
            state = { starting: new StartingSessionSignalling(), dedup: new Map() };
            this.#clients.set(client, state);
        }
        return state;
    }

    #ensureCamera() {
        if (!this.#cameraObserved) {
            const camera = this.#controller.cameraStreams;
            this.#cameraObserved = true;
            this.#observers.on(camera.events.sessionEnded, ended => this.#onSessionEnded(ended));
            return camera;
        }
        return this.#controller.cameraStreams;
    }

    #errorResponse(action: string, transaction: string, error: unknown): BridgeCommandResponse {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Camera command "${action}" failed: ${message}`);
        const response: BridgeCommandResponse = { status: "error", error: message };
        if (error instanceof ServerError && error.reason !== undefined) {
            response.reason = error.reason;
        }
        return withTransaction(response, transaction);
    }

    async #releaseAll(): Promise<void> {
        const clients = [...this.#clients.keys()];
        this.#clients.clear();
        await Promise.allSettled(clients.map(client => this.#releaseClient(client)));
    }

    async #releaseClient(client: string): Promise<void> {
        try {
            await this.#controller.cameraStreamsIfCreated?.releaseConnection(ownerIdOf(client));
        } catch (error) {
            logger.warn(`Failed to release camera sessions of MQTT client "${client}":`, error);
        }
    }
}

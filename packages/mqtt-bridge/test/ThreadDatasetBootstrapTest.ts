/**
 * @license
 * Copyright 2026 ThirdReality
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ConfigStorage } from "@matter-server/ws-controller";
import { createServer } from "node:http";
import {
    bootstrapThreadDatasetFromOtbr,
    type ThreadDatasetBootstrapController,
} from "../src/ThreadDatasetBootstrap.js";

const DATASET_A =
    "00010f02081122334455667788030a4f70656e5468726561640410000102030405060708090a0b0c0d0e0f0e080000000000010000";
// extPanId = de:ad:be:ef:ca:fe:11:22.
const DATASET_B =
    "00010f0208deadbeefcafe1122030a4f70656e5468726561640410000102030405060708090a0b0c0d0e0f0e080000000000010000";

interface FakeConfigState {
    dataset?: string;
    setCalls: number;
}

function fakeConfig(initial?: string): { config: ConfigStorage; state: FakeConfigState } {
    const state: FakeConfigState = { dataset: initial, setCalls: 0 };
    const config = {
        getThreadCredentials: () => (state.dataset === undefined ? undefined : { dataset: state.dataset }),
        setThreadCredentials: async (_id: string, dataset: string) => {
            state.setCalls += 1;
            state.dataset = dataset;
        },
    } as unknown as ConfigStorage;
    return { config, state };
}

function fakeController(opts: {
    port: number;
    addresses?: string[];
    registered?: unknown[];
}): ThreadDatasetBootstrapController {
    return {
        credentials: { register: (dataset: unknown) => opts.registered?.push(dataset) },
        borderRouters: { list: () => [{ addresses: opts.addresses ?? [] }] },
        threadDiagnostics: { restProbePort: opts.port },
    } as unknown as ThreadDatasetBootstrapController;
}

async function startDatasetServer(
    dataset: string | undefined,
    opts: { host?: string; onRequest?: () => void } = {},
): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
        if (req.url === "/node/dataset/active") {
            opts.onRequest?.();
            if (dataset === undefined) {
                res.statusCode = 204;
                res.end();
                return;
            }
            res.setHeader("Content-Type", "text/plain");
            res.end(dataset);
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise<void>(resolve => server.listen(0, opts.host ?? "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return {
        port,
        close: () =>
            new Promise<void>(resolve => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}

const FAST = { attempts: 1, retryMs: 0, requestTimeoutMs: 1_000 };

describe("Thread dataset bootstrap from OTBR REST", () => {
    it("stores the active dataset as the default commissioning entry", async () => {
        const server = await startDatasetServer(DATASET_A);
        const { config, state } = fakeConfig();
        const registered = new Array<unknown>();
        let stored = 0;
        try {
            const result = await bootstrapThreadDatasetFromOtbr({
                ...FAST,
                config,
                controller: fakeController({ port: server.port, registered }),
                onStored: () => {
                    stored += 1;
                },
            });

            expect(result).to.equal(true);
            expect(state.dataset).to.equal(DATASET_A);
            expect(registered).to.have.lengthOf(1);
            expect(stored).to.equal(1);
        } finally {
            await server.close();
        }
    });

    it("never overwrites an already stored dataset", async () => {
        const server = await startDatasetServer(DATASET_A);
        const { config, state } = fakeConfig(DATASET_B);
        let stored = 0;
        try {
            const result = await bootstrapThreadDatasetFromOtbr({
                ...FAST,
                config,
                controller: fakeController({ port: server.port }),
                onStored: () => {
                    stored += 1;
                },
            });

            expect(result).to.equal(false);
            expect(state.dataset).to.equal(DATASET_B);
            expect(state.setCalls).to.equal(0);
            expect(stored).to.equal(0);
        } finally {
            await server.close();
        }
    });

    it("keeps a dataset stored while the request was running", async () => {
        const { config, state } = fakeConfig();
        const server = await startDatasetServer(DATASET_A, {
            onRequest: () => {
                // Simulate a WebSocket/MQTT credential command landing mid-fetch.
                state.dataset = DATASET_B;
            },
        });
        try {
            const result = await bootstrapThreadDatasetFromOtbr({
                ...FAST,
                config,
                controller: fakeController({ port: server.port }),
            });

            expect(result).to.equal(false);
            expect(state.dataset).to.equal(DATASET_B);
            expect(state.setCalls).to.equal(0);
        } finally {
            await server.close();
        }
    });

    it("does nothing when the border router has no active dataset", async () => {
        const server = await startDatasetServer(undefined);
        const { config, state } = fakeConfig();
        try {
            const result = await bootstrapThreadDatasetFromOtbr({
                ...FAST,
                config,
                controller: fakeController({ port: server.port }),
            });

            expect(result).to.equal(false);
            expect(state.dataset).to.equal(undefined);
            expect(state.setCalls).to.equal(0);
        } finally {
            await server.close();
        }
    });

    it("tries the addresses of discovered Border Routers when the local OTBR does not answer", async () => {
        const server = await startDatasetServer(DATASET_A, { host: "127.0.0.2" });
        const { config, state } = fakeConfig();
        try {
            const result = await bootstrapThreadDatasetFromOtbr({
                ...FAST,
                config,
                controller: fakeController({ port: server.port, addresses: ["127.0.0.2"] }),
            });

            expect(result).to.equal(true);
            expect(state.dataset).to.equal(DATASET_A);
        } finally {
            await server.close();
        }
    });
});

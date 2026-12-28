/**
 * @license
 * Copyright 2026 ThirdReality
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from "node:http";
import { harness } from "./BridgeHarness.js";

const DATASET =
    "00010f02081122334455667788030a4f70656e5468726561640410000102030405060708090a0b0c0d0e0f0e080000000000010000";

async function startOtbr(dataset: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
        if (req.url === "/node/dataset/active") {
            res.setHeader("Content-Type", "text/plain");
            res.end(dataset);
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise<void>(resolve => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}

describe("MQTT bridge thread credential state", () => {
    it("publishes the masked thread_dataset topic after bootstrapping the dataset from the OTBR", async () => {
        const otbr = await startOtbr(DATASET);
        const h = harness({}, { withCommands: true, threadDatasetBootstrap: true, otbrUrls: [otbr.baseUrl] });
        try {
            await h.bridge.start();
            expect(h.last("matter2mqtt/bridge/thread_dataset")).to.equal("");

            // The bootstrap runs in the background after start().
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(h.last("matter2mqtt/bridge/thread_dataset")).to.equal("********");
        } finally {
            await h.bridge.stop();
            await otbr.close();
        }
    });
});

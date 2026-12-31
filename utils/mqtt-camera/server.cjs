// Independent LAN test UI. One MQTT connection and Last Will per browser tab.
const http = require("node:http");
const fs = require("node:fs");
const { randomBytes, timingSafeEqual } = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");
const mqtt = require("mqtt");
const {
    PORT = "5590",
    HOST = "0.0.0.0",
    MQTT_URL,
    MQTT_PREFIX = "matter2mqtt",
    ACCESS_CODE,
    MATTER_WS = "ws://127.0.0.1:5580/ws",
} = process.env;
if (!ACCESS_CODE || !MQTT_URL || !/^\d+$/.test(PORT) || +PORT < 1 || +PORT > 65535)
    throw Error("Check ACCESS_CODE, MQTT_URL and PORT");
const root = `${MQTT_PREFIX}/bridge`;
const assets = new Map([
    ["/", ["text/html", "index.html"]],
    ["/app.js", ["text/javascript", "app.js"]],
    ["/style.css", ["text/css", "style.css"]],
]);
const server = http.createServer((req, res) => {
    const asset = assets.get(req.url);
    if (!asset || req.method !== "GET") return res.writeHead(404).end();
    res.writeHead(200, {
        "Content-Type": asset[0] + "; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
            "default-src 'self'; connect-src 'self' ws:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
        "Referrer-Policy": "no-referrer",
    });
    res.end(fs.readFileSync(`${__dirname}/${asset[1]}`));
});
const sockets = new WebSocketServer({
    server,
    path: "/camera",
    maxPayload: 131072,
    verifyClient: ({ origin, req }) => origin === `http://${req.headers.host}`,
});
function discover() {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(MATTER_WS);
        const timer = setTimeout(() => ws.terminate(), 8000);
        ws.on("open", () => ws.send(JSON.stringify({ message_id: "list", command: "get_nodes" })));
        ws.on("message", raw => {
            try {
                const msg = JSON.parse(raw);
                if (msg.message_id !== "list") return;
                const cameras = [];
                for (const node of msg.result) {
                    if (!Number.isSafeInteger(node.node_id)) continue;
                    const attrs = node.attributes || {};
                    // Camera AV Stream Management server cluster, including bridged endpoints.
                    const endpoints = new Set();
                    for (const [path, value] of Object.entries(attrs)) {
                        const [ep, cluster, attribute] = path.split("/").map(Number);
                        if (
                            cluster === 1361 ||
                            (cluster === 29 && attribute === 1 && Array.isArray(value) && value.includes(1361))
                        )
                            endpoints.add(ep);
                    }
                    for (const ep of endpoints)
                        cameras.push({
                            node_id: node.node_id,
                            endpoint_id: ep,
                            name: attrs[`${ep}/57/5`] || attrs["0/40/5"] || attrs["0/40/3"] || "Camera",
                            available: node.available,
                        });
                }
                resolve(cameras);
            } catch {
                reject(Error("Failed to read the device list"));
            }
            ws.close();
        });
        ws.on("error", () => reject(Error("Cannot reach Matter Server")));
        ws.on("close", () => {
            clearTimeout(timer);
            reject(Error("Device list request interrupted"));
        });
    });
}
const actions = new Set(["get_capabilities", "snapshot", "start_stream", "provide_ice_candidates", "stop_stream"]);
sockets.on("connection", ws => {
    const id = "web-" + randomBytes(10).toString("hex");
    const response = `${root}/response/camera/${id}/`,
        event = `${root}/event/camera/${id}`,
        offline = `${root}/camera/${id}/offline`;
    let client,
        ready = false,
        cameras = [],
        loading = false;
    const send = msg => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    const deadline = setTimeout(() => ws.close(1008, "Login timeout"), 10000);
    async function refresh() {
        if (loading) return;
        loading = true;
        try {
            cameras = await discover();
            send({ cameras });
        } catch (e) {
            send({ error: e.message });
        } finally {
            loading = false;
        }
    }
    function connect() {
        client = mqtt.connect(MQTT_URL, {
            clientId: id,
            reconnectPeriod: 0,
            connectTimeout: 8000,
            will: { topic: offline, payload: "{}", qos: 0, retain: false },
        });
        client.on("error", () => ws.close(1011, "MQTT connection error"));
        client.on("close", () => ws.close(1011, "MQTT offline"));
        client.on("connect", () =>
            client.subscribe([response + "+", event], (err, grants) => {
                if (err || grants.some(g => g.qos === 128)) return ws.close(1011, "Subscribe failed");
                ready = true;
                send({ ready: true, id, prefix: MQTT_PREFIX });
                refresh();
            }),
        );
        client.on("message", (topic, data, packet) => {
            if (packet.retain) return;
            try {
                send({ action: topic === event ? "event" : topic.slice(response.length), message: JSON.parse(data) });
            } catch {
                send({ error: "Malformed MQTT response" });
            }
        });
    }
    ws.on("message", raw => {
        try {
            const msg = JSON.parse(raw);
            if (!client) {
                const code = Buffer.from(typeof msg.code === "string" ? msg.code : "");
                if (code.length !== Buffer.byteLength(ACCESS_CODE) || !timingSafeEqual(code, Buffer.from(ACCESS_CODE)))
                    return ws.close(1008, "Invalid access code");
                clearTimeout(deadline);
                connect();
                return;
            }
            if (!ready) return;
            const { action, payload } = msg;
            if (action === "refresh") return void refresh();
            if (
                !actions.has(action) ||
                !cameras.some(c => c.node_id === payload.node_id && c.endpoint_id === payload.endpoint_id)
            )
                return send({ error: "Select a camera from the list" });
            client.publish(`${root}/request/camera/${id}/${action}`, JSON.stringify(payload), { retain: false });
        } catch {
            send({ error: "Malformed request" });
        }
    });
    ws.on("pong", () => (ws.alive = true));
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
        clearTimeout(deadline);
        if (!client) return;
        if (client.connected) {
            client.publish(offline, "{}", { qos: 1 });
            client.end();
        } else client.end(true);
    });
});
setInterval(() => {
    for (const ws of sockets.clients) {
        if (ws.alive === false) ws.terminate();
        else {
            ws.alive = false;
            ws.ping();
        }
    }
}, 15000).unref();
server.listen(+PORT, HOST, () => console.log(`Camera test listening on ${HOST}:${PORT}`));

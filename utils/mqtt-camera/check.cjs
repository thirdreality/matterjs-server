// Read-only smoke test against a running test service. Optional --snapshot captures a JPEG in memory.
const assert = require("node:assert/strict");
const { WebSocket } = require("ws");
const origin = process.argv[2] || "http://127.0.0.1:5590";
const code =
    process.env.ACCESS_CODE ||
    require("node:fs")
        .readFileSync("/var/lib/matter-camera-test/access.env", "utf8")
        .match(/^ACCESS_CODE=(.+)$/m)[1];
const timer = setTimeout(() => {
    throw Error("Camera test timed out");
}, 30000);
const connect = () => new WebSocket(origin.replace(/^http:/, "ws:") + "/camera", { origin });
const bad = connect();
bad.on("open", () => bad.send(JSON.stringify({ code: "wrong" })));
bad.on("close", status => {
    assert.equal(status, 1008);
    console.log("Invalid code rejected");
    const ws = connect();
    let camera;
    ws.on("open", () => ws.send(JSON.stringify({ code })));
    function request(action) {
        ws.send(
            JSON.stringify({
                action,
                payload: {
                    ...camera,
                    transaction: action,
                    ...(action === "snapshot" ? { codec: "JPEG", resolution: { width: 640, height: 480 } } : {}),
                },
            }),
        );
    }
    ws.on("message", raw => {
        const { ready, cameras, action, message, error } = JSON.parse(raw);
        if (error) throw Error(error);
        if (ready) return console.log("MQTT ready");
        if (cameras) {
            const device = cameras.find(c => c.available);
            assert.ok(device, "No online camera");
            camera = { node_id: device.node_id, endpoint_id: device.endpoint_id };
            console.log(camera);
            return request("get_capabilities");
        }
        assert.equal(message.transaction, action);
        assert.equal(message.status, "ok", message.error);
        if (action === "get_capabilities") {
            console.log(message.data.features);
            if (process.argv.includes("--snapshot")) return request("snapshot");
        } else {
            assert.equal(action, "snapshot");
            const jpeg = Buffer.from(message.data.data, "base64");
            assert.equal(jpeg.readUInt16BE(), 0xffd8);
            assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
            console.log("JPEG bytes", jpeg.length);
        }
        ws.close(1000);
        clearTimeout(timer);
    });
});

// Exercise the page's signalling order without a camera or a browser.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { setImmediate: nextTurn } = require("node:timers/promises");

test("camera session 0, early ICE, stop and restart with late events", async () => {
    const ui = {},
        sent = [];
    let socket, pc;
    class WebSocket {
        static OPEN = 1;
        readyState = 1;
        constructor() {
            socket = this;
        }
        send(text) {
            sent.push(JSON.parse(text));
        }
    }
    class RTCPeerConnection {
        constructor() {
            pc = this;
        }
        addTransceiver() {}
        async createOffer() {
            return { sdp: "test" };
        }
        async setLocalDescription(description) {
            this.localDescription = description;
            this.onicecandidate({ candidate: { candidate: "local" } });
        }
        async setRemoteDescription(description) {
            this.remoteDescription = description;
        }
        async addIceCandidate(candidate) {
            assert(this.remoteDescription);
            this.remote = candidate;
        }
        close() {
            this.closed = true;
        }
    }
    const document = {
        getElementById: id =>
            (ui[id] ??= {
                value: "",
                textContent: "",
                options: [],
                add(o) {
                    this.options.push(o);
                },
                replaceChildren() {
                    this.options = [];
                },
                removeAttribute() {},
            }),
    };
    vm.runInNewContext(fs.readFileSync(`${__dirname}/app.js`, "utf8"), {
        document,
        location: { host: "localhost" },
        window: { addEventListener() {} },
        WebSocket,
        RTCPeerConnection,
        MediaStream: class {},
        Option: class {
            constructor(name, value) {
                this.value = value;
            }
        },
        setTimeout,
        clearTimeout,
    });
    ui.login.onsubmit({ preventDefault() {} });
    socket.onopen();
    const receive = msg => socket.onmessage({ data: JSON.stringify(msg) });
    receive({ ready: true });
    receive({ cameras: [{ node_id: 6, endpoint_id: 2, available: true }] });
    ui.quality.value = "auto";
    const reply = (i, data) =>
        receive({ action: sent[i].action, message: { transaction: sent[i].payload.transaction, status: "ok", data } });
    const start = async () => {
        const index = sent.length;
        const started = ui.start.onclick();
        await nextTurn();
        assert.equal(sent[index].action, "start_stream");
        assert.equal(sent[index + 1].action, "provide_ice_candidates");
        reply(index, { webrtc_session_id: 0 });
        reply(index + 1, null);
        await started;
        return sent[index].payload.client_session_key;
    };
    const stop = async () => {
        const stopped = ui.stop.onclick();
        assert.equal(sent.at(-1).action, "stop_stream");
        reply(sent.length - 1, { ended: true });
        await stopped;
        assert(pc.closed);
        assert(!ui.start.disabled);
    };
    const key = await start();
    const callback = (event_type, data) =>
        receive({
            action: "event",
            message: { event: "webrtc_callback", data: { client_session_key: key, event_type, data } },
        });
    callback("ice_candidates", { ice_candidates: ["early"] });
    callback("answer", { sdp: "answer" });
    await nextTurn();
    assert.equal(pc.remote, "early");
    await stop();
    assert.notEqual(await start(), key);
    callback("end");
    assert(!pc.closed);
    await stop();
});

"use strict";
const $ = id => document.getElementById(id);
const video = $("video");
let socket,
    active,
    stopping = false,
    sequence = 0;
const pending = new Map();
function log(line) {
    const el = $("log");
    el.textContent = (el.textContent + new Date().toLocaleTimeString() + "  " + line + "\n").slice(-9000);
    el.scrollTop = el.scrollHeight;
}
function fail(message) {
    $("error").textContent = message;
    log(message);
}
function controls() {
    const busy = !!active || stopping;
    const unavailable = !$("camera").value;
    for (const id of ["camera", "quality", "refresh"]) $(id).disabled = busy;
    $("start").disabled = busy || unavailable;
    $("stop").disabled = !active;
    $("snap").disabled = $("cap").disabled = unavailable;
}
function target() {
    return JSON.parse($("camera").value);
}
function clearDetails() {
    $("photo").hidden = true;
    $("image").removeAttribute("src");
    $("json").textContent = $("info").textContent = $("error").textContent = "";
}
function list(cameras) {
    const select = $("camera"),
        prev = select.value;
    select.replaceChildren();
    for (const { name, node_id, endpoint_id, available } of cameras) {
        const option = new Option(
            `${name} · ${node_id} / ${endpoint_id}${available ? "" : " · offline"}`,
            JSON.stringify({ node_id, endpoint_id }),
        );
        option.disabled = !available;
        select.add(option);
    }
    const selected =
        [...select.options].find(o => !o.disabled && o.value === prev) || [...select.options].find(o => !o.disabled);
    if (selected) select.value = selected.value;
    else select.add(new Option("No online cameras", "", true, true));
    if (select.value !== prev) clearDetails();
    controls();
    log(`Found ${cameras.length} camera endpoints`);
}
function request(action, fields) {
    const transaction = "t" + ++sequence;
    return new Promise((resolve, reject) => {
        if (socket?.readyState !== WebSocket.OPEN) return reject(Error("Connection closed"));
        const timer = setTimeout(() => {
            pending.delete(transaction);
            reject(Error(action + " timed out"));
        }, 45000);
        pending.set(transaction, { resolve, reject, timer, action });
        log(`↑ ${action} · ${transaction}`);
        socket.send(JSON.stringify({ action, payload: { transaction, ...fields } }));
    });
}
function receive({ ready, id, prefix, cameras, error, action, message }) {
    if (error) return fail(error);
    if (ready) {
        $("login").hidden = true;
        $("panel").hidden = false;
        $("state").textContent = "● MQTT online";
        $("route").textContent = `${prefix}/bridge · ${id}`;
        controls();
        log("Subscribed to responses and events");
        return;
    }
    if (cameras) return list(cameras);
    if (action === "event") return eventReceived(message);
    const item = pending.get(message.transaction);
    if (!item || item.action !== action) return;
    pending.delete(message.transaction);
    clearTimeout(item.timer);
    log(`↓ ${action} · ${message.transaction} · ${message.status}`);
    if (message.status === "ok") item.resolve(message.data);
    else item.reject(Error(message.error || action + " failed"));
}
$("login").onsubmit = e => {
    e.preventDefault();
    if (socket) return;
    $("error").textContent = "";
    $("state").textContent = "Connecting…";
    socket = new WebSocket(`ws://${location.host}/camera`);
    socket.onopen = () => {
        socket.send(JSON.stringify({ code: $("code").value }));
        $("code").value = "";
    };
    socket.onmessage = e => receive(JSON.parse(e.data));
    socket.onclose = e => {
        socket = null;
        release();
        clearDetails();
        $("camera").replaceChildren();
        for (const item of pending.values()) {
            clearTimeout(item.timer);
            item.reject(Error("Connection closed"));
        }
        pending.clear();
        $("login").hidden = false;
        $("panel").hidden = true;
        $("state").textContent = "Disconnected";
        if (e.code !== 1000) fail(e.code === 1008 ? "Check the access code" : e.reason || "Service connection lost");
    };
};
$("disconnect").onclick = () => socket.close(1000);
$("refresh").onclick = () => socket.send(JSON.stringify({ action: "refresh" }));
$("camera").onchange = clearDetails;
$("cap").onclick = async () => {
    const key = $("camera").value;
    try {
        const data = await request("get_capabilities", target());
        if (key !== $("camera").value) return;
        $("info").textContent = data.features.join(" · ");
        $("json").textContent = JSON.stringify(data, null, 2);
    } catch (e) {
        fail(e.message);
    }
};
$("snap").onclick = async () => {
    const key = $("camera").value;
    try {
        const data = await request("snapshot", { ...target(), codec: "JPEG", resolution: { width: 640, height: 480 } });
        if (key !== $("camera").value) return;
        const img = $("image");
        img.onload = () => {
            $("size").textContent =
                `JPEG ${img.naturalWidth} × ${img.naturalHeight} · device reported ${data.resolution.width} × ${data.resolution.height}`;
            $("photo").hidden = false;
        };
        img.onerror = () => fail("JPEG decode failed");
        $("photo").href = img.src = "data:image/jpeg;base64," + data.data;
    } catch (e) {
        fail(e.message);
    }
};
function release() {
    const old = active;
    active = null;
    clearTimeout(old?.timeout);
    old?.pc.close();
    video.srcObject = null;
    $("hint").textContent = "Waiting for playback";
    controls();
}
async function stop() {
    const s = active;
    if (!s) return;
    stopping = true;
    release();
    try {
        if (s.sent) await request("stop_stream", s.ref);
    } catch (e) {
        fail(e.message);
        socket?.close();
    } finally {
        stopping = false;
        controls();
    }
}
function abort(s, e) {
    if (active === s) {
        fail(e.message);
        void stop();
    }
}
function eventReceived({ event, data }) {
    const s = active;
    if (!s || data.client_session_key !== s.ref.client_session_key) return;
    if (event === "camera_session_ended" || data.event_type === "end") {
        log("Session ended " + (data.cause || ""));
        release();
        return;
    }
    s.queue = s.queue
        .then(async () => {
            if (active !== s) return;
            if (data.event_type === "answer") {
                await s.pc.setRemoteDescription({ type: "answer", sdp: data.data.sdp });
                log("Applied remote answer");
            } else if (data.event_type === "ice_candidates") s.remote.push(...(data.data?.ice_candidates || []));
            if (s.pc.remoteDescription) while (s.remote.length) await s.pc.addIceCandidate(s.remote.shift());
        })
        .catch(e => abort(s, e));
}
async function sendIce(s) {
    if (!s.sent || s.sending) return;
    s.sending = true;
    try {
        while (active === s && s.local.length)
            await request("provide_ice_candidates", { ...s.ref, ice_candidates: s.local.splice(0) });
    } catch (e) {
        abort(s, e);
    } finally {
        s.sending = false;
    }
}
async function start() {
    if (active || stopping) return;
    $("error").textContent = "";
    const pc = new RTCPeerConnection({ iceServers: [] });
    const s = (active = {
        pc,
        ref: { ...target(), client_session_key: `play-${++sequence}` },
        local: [],
        remote: [],
        queue: Promise.resolve(),
    });
    controls();
    $("hint").textContent = "Starting stream…";
    s.timeout = setTimeout(
        () => abort(s, Error("First video frame timed out; check the browser-camera network")),
        60000,
    );
    try {
        const stream = (video.srcObject = new MediaStream());
        pc.ontrack = e => {
            if (active === s) stream.addTrack(e.track);
        };
        pc.onconnectionstatechange = () => {
            if (active === s) {
                log("WebRTC " + pc.connectionState);
                if (pc.connectionState === "failed") abort(s, Error("WebRTC connection failed"));
            }
        };
        pc.onicecandidate = ({ candidate: c }) => {
            if (active !== s || !c) return;
            s.local.push({ candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex });
            void sendIce(s);
        };
        const frame = () => {
            if (active !== s) return;
            clearTimeout(s.timeout);
            $("hint").textContent = `Live · ${video.videoWidth} × ${video.videoHeight}`;
            log("First video frame shown");
        };
        if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(frame);
        else video.onplaying = frame;
        for (const kind of ["video", "audio"]) pc.addTransceiver(kind, { direction: "recvonly" });
        await pc.setLocalDescription(await pc.createOffer());
        if (active !== s) return;
        const [width, height] = $("quality").value.split("x").map(Number);
        const result = request("start_stream", {
            ...s.ref,
            sdp: pc.localDescription.sdp,
            stream_usage: "LiveView",
            allow_eviction: false,
            talkback: false,
            video: width ? { max_resolution: { width, height } } : {},
        });
        s.sent = true;
        void sendIce(s);
        const data = await result;
        if (active === s) log(`Stream started · session ${data.webrtc_session_id}`);
    } catch (e) {
        abort(s, e);
    }
}
$("start").onclick = () => start().catch(e => fail(e.message));
$("stop").onclick = stop;
window.addEventListener("pagehide", () => socket?.close(1000));

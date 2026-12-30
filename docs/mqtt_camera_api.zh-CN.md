# Matter 摄像头 MQTT 接口

在 Hub 上使用[独立摄像头测试页](../utils/mqtt-camera/README.md)可从局域网浏览器选择摄像头、查询能力、抓拍和播放直播。默认端口为 `5590`，由测试服务在本机连接 MQTT，浏览器无需直连 broker。

**状态：已实现。** 五条指令（`get_capabilities`、`snapshot`、`start_stream`、`provide_ice_candidates`、`stop_stream`）均已接入 MQTT bridge（`packages/mqtt-bridge/src/CameraBridge.ts`），请求 topic 为 `<prefix>/bridge/request/camera/<client>/<action>`，响应 topic 为 `<prefix>/bridge/response/camera/<client>/<action>`，事件 topic 为 `<prefix>/bridge/event/camera/<client>`。页面级会话归属、离线清理和 `start_stream` 重复请求去重均已实现。相机响应默认上限为 4 MiB（可通过 `cameraMaxResponseBytes` 配置），超限时返回小型错误响应。

HTML 通过 MQTT 查询能力、抓拍、启动和停止直播。直播时，HTML 创建 `RTCPeerConnection`，通过 MQTT 交换信令，并通过 WebRTC 接收音视频。抓拍图片直接在 MQTT 响应中返回。

## Topic 和请求配对

`<prefix>` 取 bridge 的 `--mqtt-prefix` 配置。`<client>` 由 HTML 为每次页面连接生成，使用单个 topic 层级，例如 `tab-a`，不能包含 `/`、`+` 或 `#`。同一浏览器的两个标签页也使用不同的 `<client>`。

| 方向 | Topic | 用途 |
|---|---|---|
| HTML → bridge | `<prefix>/bridge/request/camera/<client>/<action>` | 发送下表中的命令 |
| bridge → HTML | `<prefix>/bridge/response/camera/<client>/<action>` | 返回同一动作的成功或错误结果 |
| bridge → HTML | `<prefix>/bridge/event/camera/<client>` | 推送属于这个页面的会话事件 |
| HTML 或 broker → bridge | `<prefix>/bridge/camera/<client>/offline` | 页面连接结束，清理该连接的会话 |

HTML 先订阅自己的 `response/camera/<client>/+` 和 `event/camera/<client>`（均位于 `<prefix>/bridge/` 下），收到订阅确认后再发命令。以上消息均为 JSON，均使用 `retain=false`。broker 通过 ACL 控制页面可发布和订阅的 topic；`<client>` 只用于路由。

| 字段 | 作用 |
|---|---|
| `transaction` | 每条请求必填，使用由页面生成的唯一字符串。bridge 在成功和错误响应中原样返回。重发同一笔请求时沿用原值。 |
| `node_id`、`endpoint_id` | 每条请求必填，均为数值。本文以节点 `6` 的摄像头端点 `2` 为例。 |
| `client_session_key` | 每次播放生成一个新字符串。同一次开流、补候选和停流共用一个值，bridge 按页面连接和该值定位会话。 |
| `webrtc_session_id` | 服务端在开流结果和事件中返回的数值，`0` 也是有效值。HTML 可以在拿到此值之前用 `client_session_key` 取消开流。 |

## 五条指令

下表只列公共字段之外的参数。动作名作为请求和响应 topic 的最后一级。响应的 `data` 沿用现有[相机 API 数据模型](../packages/ws-client/src/models/model.ts)。

| `<action>` | 请求参数 | 成功响应的 `data` |
|---|---|---|
| `get_capabilities` | 无 | 摄像头能力、隐私状态、视频/音频/抓拍参数、资源限制、已分配流及当前会话。对应 `camera_get_capabilities`。 |
| `snapshot` | 可选 `codec`（如 `JPEG`）、`resolution`（期望尺寸，可只给宽或高）或 `max_resolution`（尺寸上限） | `data` 为 Base64 图片，另有 `codec`、实际 `resolution`、`stream_id`、`provenance` 和 `degraded`。对应 `camera_snapshot`。 |
| `start_stream` | `client_session_key`、`stream_usage`（直播填 `LiveView`）、浏览器本次生成的 `sdp` offer。可选 `video`、`audio`、`talkback`、`ice_servers` | `webrtc_session_id`、`mode`（本流程为 `provide_offer`）、`video`、`audio`、`talkback`。视频和音频结果包含所选流的 ID、编码及分配来源，缺少相应轨道时为 `null`。对应 `camera_start_stream`。 |
| `provide_ice_candidates` | `client_session_key`、`ice_candidates` 数组，每项包含 `candidate` 及浏览器提供的 `sdpMid`、`sdpMLineIndex` | `null`。对应 `camera_provide_ice_candidates`。 |
| `stop_stream` | `client_session_key` | `{"ended":true}` 表示本次操作结束或取消了会话。若会话已消失，也可能返回 `{"ended":false}`。对应 `camera_stop_stream`。 |

### 示例：抓取 JPEG

在 `<prefix>/bridge/request/camera/tab-a/snapshot` 发布：

```json
{"transaction":"req-1","node_id":6,"endpoint_id":2,"codec":"JPEG","resolution":{"width":320,"height":240}}
```

在 `<prefix>/bridge/response/camera/tab-a/snapshot` 接收。下面的图片内容为占位符：

```json
{"status":"ok","transaction":"req-1","data":{"codec":"JPEG","resolution":{"width":640,"height":480},"data":"<Base64 图片>","stream_id":1,"provenance":"reused","degraded":false}}
```

HTML 用 `data.codec` 选择 MIME 类型，按 `data.resolution` 读取实际尺寸。bridge 在发布前检查完整 JSON（含 Base64）是否超过有效 MQTT 报文上限，超限时在同一响应 topic 返回小型错误消息。

### 示例：启动、补候选、停止

以下三条消息分别发布到 `start_stream`、`provide_ice_candidates`、`stop_stream`，沿用同一个页面和会话键。信令字符串为占位符：

```json
{"transaction":"req-2","node_id":6,"endpoint_id":2,"client_session_key":"play-1","stream_usage":"LiveView","video":{"max_resolution":{"width":1280,"height":720}},"talkback":false,"sdp":"<本次 offer SDP>"}
```

```json
{"transaction":"req-3","node_id":6,"endpoint_id":2,"client_session_key":"play-1","ice_candidates":[{"candidate":"<本地 ICE candidate>","sdpMid":"0","sdpMLineIndex":0}]}
```

```json
{"transaction":"req-4","node_id":6,"endpoint_id":2,"client_session_key":"play-1"}
```

`video.max_resolution` 是上限。比如请求 `1280×720` 时，服务端可以复用现有 `640×480` 视频流。HTML 从 `data.video` 读取所选流的参数，从播放器读取实际播放尺寸。切换分辨率或对讲模式时，先停旧会话，再以新键发 `start_stream`。对讲开启时，浏览器的 offer 也需要允许发送音频。

## 播放时序与事件

1. HTML 建立播放器并保存 `client_session_key`，设置本地 offer 后发 `start_stream`。此后即可按同一键发送本地 ICE 候选，无须等开流响应。
2. bridge 返回开流结果。摄像头的 Answer 通过页面的事件 topic 单独到达。HTML 按 `client_session_key` 找到播放器，调用 `setRemoteDescription`。
3. `ice_candidates` 事件可以早于 Answer。HTML 先按会话暂存远端候选，设置远端描述后再调用 `addIceCandidate`。开流成功响应本身不代表已有视频帧。
4. 用户停止时发 `stop_stream` 并关闭本地播放器。摄像头先结束时，HTML 按结束事件清理。停流响应和结束事件可以交错；同一会话只清理一次，旧会话的迟到事件不能关闭后启动的播放器。

下列 JSON 是同一个事件 topic 上的独立消息示例：

```json
{"event":"webrtc_callback","data":{"event_type":"answer","node_id":6,"endpoint_id":2,"fabric_index":1,"webrtc_session_id":8,"client_session_key":"play-1","data":{"sdp":"<远端 answer SDP>"}}}
```

```json
{"event":"webrtc_callback","data":{"event_type":"ice_candidates","node_id":6,"endpoint_id":2,"fabric_index":1,"webrtc_session_id":8,"client_session_key":"play-1","data":{"ice_candidates":[{"candidate":"<远端 ICE candidate>","sdpMid":"0","sdpMLineIndex":0}]}}}
```

```json
{"event":"camera_session_ended","data":{"node_id":6,"endpoint_id":2,"webrtc_session_id":8,"client_session_key":"play-1","cause":"camera_dropped"}}
```

摄像头主动结束时，还可能收到 `event_type="end"` 的 `webrtc_callback`。正常调用 `stop_stream` 的页面可以直接使用停流响应，无须等待结束事件。

## 错误、重复请求与断线

- **错误响应。** 沿用 bridge 的 `status`、`error`、可选 `reason` 和 `transaction`。例如缺少 offer 时返回 `{"status":"error","transaction":"req-2","error":"Missing sdp"}`。页面用 `status` 判断结果，展示 `error`。
- **重复开流。** bridge 按 `<client>` 和 `transaction` 识别重复的 `start_stream`。相同请求正在处理时复用同一处理结果，已处理时返回原结果；同一交易号携带不同参数时返回错误。这样一次重发只创建一个播放会话。
- **页面隔离。** bridge 为每个 `<client>` 建立独立的会话归属。即使两个页面都选节点 `6`、端点 `2`，也只向各自的 topic 发送结果、图片和回调。一个页面停止播放只影响自己的会话。
- **断线清理。** HTML 在建立 MQTT 连接时把本页面的 `offline` topic 配成 Last Will，payload 为 `{}`，`retain=false`。主动断开前先停流并发送 `offline`；异常断开由 broker 发布遗嘱。bridge 收到后回收该连接已建立及正在启动的会话。重连生成新 `<client>`，避免旧连接的迟到通知清理新会话。bridge 自身关停或失去 broker 连接时也回收其持有的相机会话。

## 测试与验收

以下是接口实现后的验收用例。开发机和 CI 可以先测五条 MQTT 指令，包括开流和停流，无需摄像头或浏览器。真机联调时再验证设备能返回可用的图片和媒体。本文中的 SDP 和 Base64 占位符仅用于展示消息结构。

### 开发机：验证 MQTT 命令和会话归属

复用 [BridgeHarness](../packages/mqtt-bridge/test/BridgeHarness.ts) 的 `send(topic, payload)` 向真实 `MqttBridge` 消息入口注入请求，检查 `published` 中的 topic、JSON 和 retain 标志。现有 harness 已能记录发布消息；实现相机命令时，需要给它补一个可注入的假相机服务，记录方法、参数、调用次数和 owner，并由测试决定何时返回结果或触发事件。异步用例等目标响应或事件，并设失败超时。

| 用例 | 输入或操作 | 通过条件 |
|---|---|---|
| 能力与抓拍 | 同一页面并发发送 `get_capabilities`、`snapshot`，让抓拍先完成 | 两个响应各自匹配动作、页面和 `transaction`。抓拍 Base64 解码后与测试图片字节一致，尺寸等于服务返回值。另用超过测试报文上限的图片，断言收到同一交易号的小型错误响应。 |
| 开流、补候选、停流 | 发 `start_stream`，暂缓假相机的开流结果；用同一键发 `provide_ice_candidates`，随后完成开流，再发 `stop_stream` | 三条命令到达正确的 owner，输入的分辨率上限和候选保持原值；分别返回开流结果、`null` 和 `ended`。单独覆盖设备返回会话 ID `0`。 |
| 回调顺序与取消 | 先推远端候选，再推 Answer；另一次在开流尚未完成时发停流 | 两个事件携带同一页面和会话键。取消后，即使旧开流结果迟到，也不会留下活动会话或把旧回调送给下一次播放。 |
| 重发与错误 | 相同交易号和参数在开流处理中、完成后各重发一次；再用同一交易号换参数。另发一个缺 `sdp` 的请求 | 三次相同请求只启动一个底层会话；冲突参数和缺字段分别返回 `status="error"`。每个响应回传原 `transaction`。 |
| 两个页面与清理 | A、B 以相同 `client_session_key` 访问同一端点；结束 A 或向其 `offline` topic 发布 `{}` | 各自只收到本页的结果和事件；A 的活动及待建立会话均被清理，B 保持可用。所有相机响应和事件均为 `retain=false`。 |

### 测试 broker：先验证一问一答

在有 Mosquitto 客户端的开发机上运行。两个终端都设置相同的 `BROKER`、`PREFIX`、`CLIENT`，并按部署配置补充认证和 TLS 参数。下面使用示例节点 `6`、端点 `2`，联调时替换为实际设备。每次运行用新的 `CLIENT`。

终端一先订阅响应。看到 `SUBACK` 后再从终端二发布，避免漏掉非保留响应。

```sh
mosquitto_sub -h "$BROKER" -d -v -t "$PREFIX/bridge/response/camera/$CLIENT/get_capabilities"
```

```sh
mosquitto_pub -h "$BROKER" -t "$PREFIX/bridge/request/camera/$CLIENT/get_capabilities" \
  -m '{"transaction":"probe-1","node_id":6,"endpoint_id":2}'
```

通过条件是终端一在正确 topic 收到 `transaction="probe-1"`、`status="ok"`，并能读出 `data.features`。再使用具备 Last Will 的测试客户端模拟连接中断，保持另一个客户端在线，确认 broker 实际投递 `offline` 且 bridge 只回收掉线页面的会话。该项需要真实 broker，直接向 harness 注入 `offline` 只能验证 bridge 收到消息后的处理。

### 共用现有 Matter 控制器的真机联调

适用于已有摄像头配对到 Matter Server、计划临时切换到 MQTT bridge 服务的网关。先确认待测安装包已实现上述相机动作，并确认外部测试客户端能登录网关的 broker。broker 账号由本机客户端配置或凭据管理工具提供。

1. 记录原服务的存储目录、fabric ID、vendor ID、监听端口和服务状态。停止原服务并确认进程退出后，备份整个存储目录，保留属主和权限。存储目录包含控制器身份和配对数据。
2. 通过临时服务参数将 MQTT bridge 的 `--storage-path` 指向原目录（例如 `/var/lib/homeassistant/matter_server`），沿用原控制器参数，连接网关上的 Mosquitto。整个联调期间只运行一个控制器进程。
3. 在另一台机器将 `BROKER` 设为网关地址，使用 bridge 实际配置的 `PREFIX`。先订阅响应，再对已配对的相机执行上一节的 `get_capabilities`；核对交易号和设备能力后，再发 `snapshot` 并验证返回的 JPEG。若返回 `unknown command`，先核对安装包版本和命令路由。
4. 测试结束后停止 MQTT bridge，撤销临时服务参数，恢复原服务。确认原控制器能读回已配对节点，且 HA 能重新连接。若两个服务版本不同，先确认旧版本能读取测试后的存储格式，再恢复运行。

### HTML 与真机：验证用户实际操作

1. **抓拍。** HTML 发起 `snapshot` 后展示 JPEG。浏览器应能解码该图片，图片的 `naturalWidth`、`naturalHeight` 与响应中的 `resolution` 一致。
2. **直播。** 由 HTML 生成本次真实 offer 和候选。记录开流结果、Answer 以及播放器首帧三个独立结果。需要验收画面时，可用 `requestVideoFrameCallback` 确认有帧提交显示。仅验收 MQTT 协议时，使用上面的命令和回调断言即可。
3. **停流与重开。** 记录停流前的会话 ID，停止后检查该 ID 已从当前会话中移除；再以新键开流。已有其他观看者时，核对其他会话仍在。允许已分配的视频流继续保留供复用。

现有 MQTT 的连接配置、基础响应格式和其他设备指令见 [MQTT API 文档](mqtt_api.zh-CN.md)。

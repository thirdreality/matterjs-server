# Matter 摄像头 MQTT 测试页

在运行 MQTT bridge 的 Hub 上安装含测试工具的 deb 后，使用 root 执行：

```sh
matter-camera-test start      # 显示地址和访问码
matter-camera-test status
matter-camera-test code       # 再次查看
matter-camera-test reset-code # 换码，重启正在运行的测试服务
matter-camera-test port 5591  # 持久化端口；运行时自动重启
matter-camera-test stop
```

浏览器访问 `http://<Hub-IP>:5590/`，输入等号后的访问码，点「连接 MQTT」。选择摄像头后可查询能力、抓拍、下载 JPEG 或开始直播。直播默认静音，可通过视频控件打开声音。切换设备或分辨率前先停止直播。页面分别记录请求、响应、Answer、WebRTC 连接状态和首帧。开流成功后如果没有首帧，请检查浏览器能否直达摄像头，本页不配置 TURN。

本工具按需启动，测试完成后运行 `systemctl stop matter-camera-test`。HTTP 和信令没有 TLS，只用于可信的测试局域网。默认监听所有 IPv4 接口。独立访问码仅保护测试页，不改变原 Matter Server 的访问策略。

## 配置

首次启动（包括直接 systemctl start）在 /var/lib/matter-camera-test/（root 0700）生成 access.env（0600，96 位随机），重启和升级保留。port.env 由 CLI 管理。可选的 configuration.env 可覆盖 HOST、MATTER_WS、MQTT_URL 和 MQTT_PREFIX，修改后重启。不要公开这些文件。原型版 /etc/default/matter-camera-test 不再读取。

打包时将 bridge 的 unit 先放到目标树，执行 `DESTDIR=/path/to/target UNITDIR=usr/lib/systemd/system ./utils/mqtt-camera/install.sh`。脚本仅安装文件，不启动服务。可设置 `BRIDGE_ENV` 指向平台提供的 MQTT 环境文件（绝对路径），否则读取目标树的 bridge unit。运行时复用 /opt/matter2mqtt/node_modules。Buildroot 将 /var/lib/matter-camera-test 映射到 /data 下可写持久化目录，属主 root、模式 0700，恢复出厂时清除。不要在镜像内预置 access.env。

服务用 `get_nodes` 读取 5580 的端点列表，只向页面传送摄像头名称、节点号、端点号和在线状态。仅列出有 Camera AV Stream Management 集群且节点号在 JavaScript 安全整数范围内的端点。五个操作均使用 [MQTT camera API](../../docs/mqtt_camera_api.zh-CN.md)。每个标签页独立连接，关闭时发送 offline，异常断线由 MQTT Last Will 清理。浏览器不接触 broker 凭据。

## 实机检查

在已安装 npm 依赖的仓库中运行。默认查询第一台在线摄像头，加 `--snapshot` 会抓拍一张，在内存中检查 JPEG 开头和结尾，不写文件。

```sh
node utils/mqtt-camera/check.cjs http://127.0.0.1:5590 --snapshot
```

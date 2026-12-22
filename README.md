# 家庭 Wi-Fi 设备管家（home-wifi-manager）

Windows 上管理家里 Wi-Fi 连接设备的小工具：扫出谁在联网、标出陌生设备；可选接入中国移动光猫 / 中兴副路由，看型号与信号、看 WiFi 频段、拉黑踢下线、单设备限速。零第三方依赖（Node 18+），单 exe 可运行，数据只存本机。

## 下载使用

- 到 [Releases](https://github.com/CY1511/home-wifi-manager/releases/latest) 下载 `home-wifi-manager.exe`，双击即用（会自动打开浏览器；控制台窗口保持开着，关掉窗口 = 停止服务）
- 或者源码运行：`node server.js --open`（或双击 `start.bat`）
- 默认地址 <http://127.0.0.1:5175>，首次扫描约 5–8 秒

## 能做什么

- **设备发现**：扫描局域网 + ARP 邻居表（手机禁 ping 也能判在线）
- **陌生设备提醒**：新设备横幅标出，一键 信任 / 忽略 / 改名 / 拉黑
- **看型号**：光猫 DHCP 主机名、设备类型、信号强度；副路由 WiFi 频段（2.4G / 5G）
- **拉黑 / 踢下线**：同时写入光猫和副路由黑名单，解封两边一起删
- **单设备限速**：走副路由 QoS，上行 / 下行分别限速（Mbps，0 = 不限）
- 每 60 秒自动扫描，上线 / 离线 / 新设备都有动态记录

## 网关联动（可选）

不填也能用扫描和信任管理。需要看型号 / 拉黑 / 限速时，打开页面底部「网关联动」，填网关后台地址、账号、密码并保存即可；账号密码只存在本机 `data/router.json`。

- 光猫：中国移动 H2-3（Boa 后台，普通账号即可）——主机名 / 型号 / 信号、MAC 黑名单
- 副路由：中兴 ZN-AX1800 Pro（AP / 桥接模式，JSON-RPC）——WiFi 频段、MAC 黑名单、QoS 限速
- 其他型号 / 固件未验证；网关密码错 3 次会锁 1 分钟；工具与网关后台网页同时登录可能互相挤下线

## 说明

- 系统：Windows 10 / 11（源码运行需 Node.js 18+）
- 数据都在 `data/`（已 gitignore）：设备记录 `devices.json`、网关账号 `router.json`、OUI 厂商库 `oui.csv`（首次自动下载约 4 MB）
- 默认只监听 `127.0.0.1`；`--host=0.0.0.0` 可让手机访问，但没有登录鉴权，只在可信网络用
- 参数：`--port=5175`、`--host=127.0.0.1`、`--subnet=192.168.1.0/24`、`--open`（exe 默认打开浏览器，加 `--no-open` 关闭）
- 随机 MAC 的手机能发现在线但认不出品牌；换了随机 MAC 会被当成新设备，需要重新拉黑（或在手机里关闭该 WiFi 的随机 MAC）
- 只用于管理自己的家庭网络

## 自行打包 exe

```bash
npm install
npm run build:exe   # dist/home-wifi-manager.exe（含图标和版本信息，约 83 MB）
```

用 Node.js SEA 打包：`scripts/build-exe.mjs`、`scripts/make-icon.mjs`、`sea-config.json`；依赖 `postject`（注入 blob）和 `resedit`（写图标 / 版本信息）。

## License

[MIT](./LICENSE)

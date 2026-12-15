# 重置雷达 · magpie-reset-radar

Magpie 插件。把 **Codex / Claude / Antigravity** 三个供应商的账号剩余额度、公开重置预告与已落地的重置记录，连同**邮件通知**，收进一块面板。前端零依赖，后端只用 Node 原生模块。

当前版本：`0.7.1`

---

## 功能

| 能力 | 说明 |
| --- | --- |
| 额度总览 | 读取 magpie 的 `quotas.json`，按账号显示各窗口剩余额度与重置时间 |
| 窗口倒计时 | 每个窗口在重置时间后追加「还剩多久」，随时间自行递减；最后半小时转为强调色，到点显示「等待新读数」 |
| 品牌配色 | 额度条按供应商取品牌色：Claude 单色粘土橙、Codex 三段紫蓝渐变、Antigravity 四色彩虹；浅色主题用压深一档的值保证对比度 |
| 账号对账 | 以 `logins.json` 为准过滤：已从账号池删除的账号不再残留（magpie 自身会永久缓存旧读数） |
| 公开重置雷达 | 拉取 radarultra 的开放数据，展示重置预告与已完成记录，统一换算北京时间 |
| 显示开关 | 主页面右上角「显示设置」按钮展开面板，勾选 Codex / Claude / Antigravity 的显示与隐藏；状态随插件配置持久化 |
| 邮件通知 | 两类事件：新预告、重置完成。SMTP 直连，支持 465 隐式 TLS 与 587/STARTTLS |
| UI 内配置 | 收件人、SMTP 服务器、端口、账号、授权码、发件人显示，全部在页面里改，不必手写配置文件 |
| 测试发信 | 「保存并发送测试邮件」走完整链路，失败原因回显到面板 |

## 目录结构

```
magpie-reset-radar/
├── index.mjs           插件入口：定时刷新、写快照、把页面配置合到发信配置
├── radar.mjs           公开重置数据的抓取与归一化
├── quotas.mjs          读取 magpie 的 quotas.json / logins.json，做账号对账
├── notify.mjs          SMTP 客户端、事件比对、测试邮件、投递状态
├── package.json        插件清单（magpie 字段决定页面与面板注册）
├── notify.example.json 发信配置样例
└── page/
    ├── index.html      主页面（含邮件设置面板）
    ├── usage.html      额度面板（侧栏 slot: usage）
    ├── app.js          渲染与交互
    ├── style.css       样式
    └── *.svg           供应商图标
```

`page/data.js` 与 `page/quotas-data.js` 是**运行时快照**，由插件写入，已在 `.gitignore` 中排除；首次安装后为空，等待第一次刷新生成。

## 安装

1. 把整个目录放到 magpie 的本地插件目录：

   ```
   ~/.config/magpie/local-plugins/magpie-reset-radar/
   ```

   Docker 部署时对应容器内 `/config/magpie/local-plugins/magpie-reset-radar/`，即宿主机映射目录下的 `local-plugins/`。

2. 在 magpie 的插件设置里启用「重置雷达」。页面与侧栏面板会同时出现。

3. 目录归属需与 magpie 进程的 uid 一致，否则插件写不了快照（表现为面板一直显示「正在读取数据」）。

依赖：Node 18+。无第三方包，不需要 `npm install`。

## 数据来源与刷新节奏

| 数据 | 来源 | 频率 |
| --- | --- | --- |
| 重置预告 / 记录 | `data.radarultra.com` 开放数据 | 5 分钟 |
| 额度读数 | magpie `quotas.json` | 30 秒 |
| 账号池 | magpie `logins.json` | 随额度刷新 |

配置目录按 magpie 的约定解析：`XDG_CONFIG_HOME`（若为绝对路径）否则 `~/.config`，再拼 `magpie/`；插件位于 `local-plugins/` 时自动回退到上一级。

抓取失败不会清空面板：上一份快照保留并标记 `stale`，状态行提示「更新延迟」。

## 邮件通知

### 页面配置（推荐）

主页面右上角「邮件设置」：

- 收件地址：最多 5 个，逗号或空格分隔
- 发信时机：新预告 / 重置完成，各自独立开关
- 发信服务器：SMTP 主机、端口、发信账号、授权码、发件人显示

QQ 邮箱用 `smtp.qq.com:465`（隐式 TLS），授权码在邮箱设置里单独生成，**不是登录密码**。

保存后配置写入 magpie 的 `plugins.json`，页面**不回显已保存的授权码**，留空表示不改动。

### 配置文件

也可以把 `notify.example.json` 复制为 `notify.json` 手写：

```json
{
  "enabled": true,
  "smtp": {
    "host": "smtp.qq.com",
    "port": 465,
    "secure": true,
    "user": "you@qq.com",
    "pass": "邮箱授权码",
    "from": "重置雷达 <you@qq.com>"
  },
  "to": ["you@qq.com"],
  "events": { "preview": true, "reset": true },
  "subjectPrefix": "[重置雷达]",
  "timeoutMs": 20000
}
```

优先级：**页面保存的值覆盖 `notify.json`，且按字段合并**——页面只填了端口，就不会把文件里的主机和账号清空。

`enabled: false` 且页面未保存过发信配置时，发信整体关闭并回显原因。

### 路径覆盖

| 环境变量 | 作用 |
| --- | --- |
| `RADAR_NOTIFY_CONFIG` | 指定 `notify.json` 路径 |
| `RADAR_NOTIFY_STATE` | 指定投递状态文件（`notify-state.json`）路径 |

## 实现要点

几个不显眼但会咬人的地方，记录在此：

1. **iframe 没有 `allow-forms`**：页面跑在 `sandbox="allow-scripts"` 的 iframe 里，表单 `submit` 事件永远不触发。所以提交按钮是 `type="button"`，由 `click` 与输入框 `keydown` 主动调提交函数。
2. **保存配置会触发插件重载**：写 `plugins.json` 后 magpie 重新导入中间件，旧实例的定时器还在跑。运行时状态因此挂在 `globalThis`（`Symbol.for` 单例），保证只有一套定时器和一份配置。
3. **重载会把空配置喂给旧刷新**：每份配置对应一个 `version` 代际，异步刷新回来时版本不一致就丢弃结果，避免「未配置」覆盖掉有效快照。
4. **测试邮件不能只靠内存标记**：重载会丢掉 `notifyPingAt` 的内存记录，改为在状态文件里认领（`claimTestPing`），首次加载也会服务一次未认领的请求。
5. **收件地址不进日志**：发信成功、测试发信、`--status` 三处输出都过 `maskRecipients()`，只留首字符与域名（`a***@qq.com`）。日志经常被贴到 issue 或容器输出里，完整地址没必要跟着走。
6. **倒计时的基准不是浏览器时钟**：`resetsAt`（供应商给的）与 `checkedAt`（写快照那台机器给的）相减，得到快照时刻的真实剩余；之后只用本地「已经过了多久」递减。浏览器时钟快慢只影响绝对时间的显示，不会让倒计时凭空多出或少掉几分钟。
7. **精度随剩余时间给**：超过 1 小时只到分钟，最后一小时才出现秒，最后半小时转强调色——五小时的窗口每秒跳一次纯属噪声。缓存读数（那行写「原定刷新」的）不显示倒计时，因为那个时间本身就是估计值。
8. **进度条不是 `<meter>`**：Chromium 会忽略 `::-webkit-meter-optimum-value` 的 `background-image`（实测计算值是 `none`），渐变在上面根本画不出来。改成 `div` + `role="meter"`，填充层铺满整条渐变再用 `clip-path` 按百分比裁切——颜色因此固定在轨道上，额度下降时露出的是一段更短的彩虹，而不是被压扁的整条。
9. **品牌色要按主题取两套值**：直接照搬原始品牌色会掉对比度——Codex 的浅端 `#B1A7FF` 在浅色轨道上只有 1.65:1（几乎看不见），深端 `#3941FF` 在深色轨道上只有 1.76:1。所以浅色主题用压深一档的 `#7360E0 → #5E74E0 → #3941FF`，深色主题用 `#B1A7FF → #7A9DFF → #7381FF`；Claude 同理（浅 `#C9603F` / 深 `#D97757`）。三段色都实测 ≥3:1 才落笔。
10. **按压反馈**：`pointerdown` 委托给 `button` 与 `.pill`，按落点到最远角的距离生成一个 `.ripple` 圆晕，`animationend` 自删；`prefers-reduced-motion` 下不生成也不缩放。展开态靠 `.pill[aria-expanded="true"]` 保持蓝描边 + 浅蓝底——必须带 `:hover` 变体，否则鼠标还停在按钮上时会被 `button:hover` 的灰底盖掉。

## 开发

单跑一次刷新，验证抓取与写快照：

```bash
node index.mjs
# [reset-radar] 3/3 sources refreshed
```

退出码非 0 表示有数据源失败。日志统一以 `[reset-radar]` 前缀输出到 stderr。

## 已知限制

- 只读 magpie 已有的额度与账号数据，不自行登录供应商；额度为 magpie 的读数，不是实时查询。
- 倒计时以快照时刻为基准，误差不超过一个快照周期（30 秒），与额度数值本身的时效一致。
- 公开重置数据由第三方聚合，可能滞后或缺失。
- SMTP 为直连，凭据安全性取决于本机与 magpie 配置文件权限（`plugins.json` 为 600）。

## License

[MIT](./LICENSE) © 2026 DC1024

供应商图标各有出处，署名与许可保留在每个 SVG 的首行注释里：

| 文件 | 出处 | 许可 |
| --- | --- | --- |
| `page/codex.svg` | Lobe Icons | MIT |
| `page/claude.svg` | Simple Icons | CC0-1.0 |
| `page/antigravity.svg` | Google Antigravity press assets | 仅作供应商标识，商标归 Google 所有 |

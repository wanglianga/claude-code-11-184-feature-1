# 试镜评阅台（Audition Review Platform）

评委看八分钟试镜、拖动进度条对照两位演员的相近动作、回到原片按**真实看到的画面**留评语的评阅系统。
演员按角色提交/撤回试镜片；评委匿名看片、留评语、发复试邀请；评语绑定截帧与版次，后补素材不改写旧评语。

- 前端：React 18 + TypeScript + Vite（`web/`）
- 后端：Node.js + Fastify + PostgreSQL（`server/`）
- 样片：3 份可生成的 1920×1080 / 30fps / 8 分钟样片（`media-gen/`），原始媒体各 ≥ 70 MiB
- 视频编码：**VP9（fMP4-HLS）**——开源 Chromium 未内置 H.264 授权，VP9 保证任意新 Chromium 都能用 MSE 解码播放
- 验证：Playwright（新 Chromium，6 Mbps / 100 ms RTT）端到端脚本（`e2e/`）

## 功能

| 角色 | 能力 |
| --- | --- |
| 演员 | 按角色提交试镜片（同角色重复提交自动递增版次 v1/v2…）、撤回提交、查看匿名评委的评语与复试邀请 |
| 评委 | 浏览在架提交、匿名看片；进度条悬停/拖动显示对应时点预览；评语必须"记录当前画面"（截帧+帧码时点）才能提交；按评语查回真实画面/原片/角色说明；发送复试邀请（对演员匿名） |

关键机制：

- **帧码条**：每帧右下角烧录 26 个色块（2 位校验 + 24 位帧号），画面同时写明角色、版次、时点（`T+mm:ss.mmm`）与当前提示词。浏览器端逐帧解码，播放器同时显示"进度条读数"与"画面帧码时点"——进度条到位而画面未到位时一目了然，评语只认帧码。
- **亚秒动作**：提示词脚本含相距不足 1 秒的不同动作（04:10.000 举杯邀月 → 04:10.500 饮酒入喉 → 04:11.000 掷杯于地），拖动预览按 0.5s 一帧取图，可区分两个位置。
- **拖动预览**：进入评阅即后台预载本片全部雪碧图（2fps、160×90、10×6 拼版），拖动/悬停 250ms 内即可显示对应预览。
- **快速 seek**：VP9/fMP4-HLS 2 秒分片、GOP 对齐，缓冲窗口 4s，松手后 ≤1.6s 显示落点画面。
- **评语不可改写**：评语存截帧图片 + 帧码时点 + 提交版次；演员补交新版次或撤回后，旧评语仍指向原版次的画面与原片。

## 快速开始（本地）

前置：Node 22、Python 3.12、PostgreSQL（`postgres://ccdev:ccdev@127.0.0.1:5432/ccdev`）、ffmpeg（或 `pip install imageio-ffmpeg` 自动提供）。

```bash
# 1. 安装依赖
npm run install:all          # server / web / e2e 三处 npm install

# 2. 生成样片（3 份 8 分钟样片 + 1 份 12 秒上传测试片，CPU 约 10-40 分钟）
python3 -m venv .venv && .venv/bin/pip install -r media-gen/requirements.txt
npm run gen:samples          # 产物在 media/，含 manifest.json

# 3. 构建前端并启动后端（后端同时托管前端与 /media）
npm run build
npm start                    # http://127.0.0.1:8080
```

开发模式（前后端热更新）：

```bash
npm run dev:server           # tsx watch，:8080
npm run dev:web              # vite，:5173（代理 /api、/media 到 8080）
```

## Docker（一键）

```bash
docker compose up --build
# 首次启动若 media/ 为空会自动生成样片（约 10-40 分钟）；
# 若已在宿主机执行过 npm run gen:samples，media/ 目录挂载后直接复用，秒级启动。
```

服务：app（:8080）+ db（PostgreSQL 18，ccdev/ccdev）。数据保存在 `pgdata` volume，
媒体与密钥分别挂载 `./media`、`./data`。

## 测试账号

| 账号 | 密码 | 角色 |
| --- | --- | --- |
| actor1 | actor1 | 演员·沈一舟（样片：侠客沈青 v1、老者周翁 v1） |
| actor2 | actor2 | 演员·陆千寻（样片：侠客沈青 v1，用于对照） |
| judge1 | judge1 | 评委·周 |
| judge2 | judge2 | 评委·吴 |

> 仅用于本地/隔离环境演示，非生产配置。

## 验证方式

```bash
npm start                  # 先启动服务（另开终端）
npm run verify             # Playwright E2E，报告输出到 e2e/report/report.md
# 若服务运行在 Docker/其他地址：BASE_URL=http://127.0.0.1:8080 npm run verify
```

E2E 在新 Chromium 上施加 6 Mbps 下行 / 100 ms RTT（CDP `Network.emulateNetworkConditions`），完整执行：

1. 评委打开侠客沈青 v1（演员沈一舟），**近处回跳** 5 个落点（112.3–130.4s）、**远处查看** 3 个落点（24.6/431.7/250.5s）；
2. 换片对照陆千寻的 v1（250.5/118.9s 两个落点）后返回，**连续播放 5 秒**；
3. 10 个落点各停 250ms 检查预览（要求 ≥8 次出现对应预览），松手后按帧码计时（要求 ≤1.6s 显示落点画面）；
4. 在 250.5s 与 121.2s 各留一条评语后退出登录——统计此窗口内全部 `/media/` 线网响应体（要求 ≤ 36 MiB），
   未选择的第三份样片（老者周翁）必须零下载；
5. 用两条评语查回：帧图帧码 == 评语记录时点、原片定位到对应版次对应时点、角色说明可见、原片 HEAD ≥ 70 MiB；
6. 发送复试邀请；演员端验证评语/邀请均为匿名，随后上传 v2（12 秒测试片）——断言旧评语仍指向 v1 的帧图与原片（后补素材不改写旧评语），再撤回 v2，评委列表不再可见。

断言与指标（分阶段等待/响应体）见 `e2e/report/report.md` 与 `report.json`。

### 本次交付前的实际验证结果

<!-- VERIFY:RESULTS -->
2026-12-10 在本容器（2 核 CPU 配额）实际执行 `npm run verify`，**22/22 断言全部通过**
（完整数据见 `e2e/report/report.md` / `report.json`；另在脏库上复跑一次同样 22/22 通过，脚本可重复执行）：

- **预览**：10/10 个落点在 250ms 停留内出现对应预览（实测毫秒级）。
- **落画**：10/10 个落点松手后 ≤1.6s 显示落点画面（实测最大 952ms，帧码逐帧核对）。
- **流量**：留两条评语并退出的会话窗口内，媒体+预览线网响应体合计 **13.87 MiB**（上限 36 MiB，170 个媒体请求）；
  未选择的第三份样片（老者周翁）线网字节 **0**。
- **分阶段记录**：近处回跳 5 落点（最大落画 952ms，媒体 2.96 MiB）、远处查看 5 落点（最大 944ms，6.51 MiB）、
  连续播放 5s（启动 199ms、墙钟 5213ms、欠载 0 次、播放期媒体 0.84 MiB）。
- **评语查回**：两条评语的截帧帧码与记录时点一致（250.467s / 121.167s）；原片定位到对应版次对应时点；
  角色说明可见；原片 HEAD 均 >70MiB。
- **业务流**：演员端评语/邀请均为匿名；补交新版次后旧评语仍指向 v1 的帧图与原片；撤回后评委列表不可见。
- **样片**：3 份 1920×1080/30fps/480s，原始媒体各 101.31 / 101.17 / 101.10 MiB（≥70MiB）；
  提示词脚本含相距 0.5s 的不同动作（04:10.000 举杯邀月 / 04:10.500 饮酒入喉 / 04:11.000 掷杯于地）。

另实际执行过：生产构建（`npm run build`）后 `node server/dist/index.js` 启动并冒烟通过
（SPA 路由、HLS 播放清单、雪碧图、上传转码、撤回接口均 200/正常）。
Dockerfile/Compose 已提供但未在本容器内构建运行（本容器无 docker 命令）。
<!-- /VERIFY:RESULTS -->

## 目录结构

```
server/    Fastify 后端：认证(cookie+HMAC)、提交/撤回、评语(截帧绑定)、邀请、媒体管线(ffmpeg→VP9/fMP4-HLS+雪碧)
web/       React+Vite 前端：评阅台（播放器/拖动预览/帧码）、演员台、评语详情
media-gen/ 样片生成器（Python+numpy/PIL→ffmpeg libvpx-vp9 CBR），prompts.json 为提示词脚本
e2e/       Playwright 验证脚本（6Mbps/100ms 节流、帧码解码、流量统计）
media/     生成的媒体（originals/hls/sprites/frames/incoming + manifest.json）
```

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | 8080 | 服务端口 |
| `DATABASE_URL` | `postgres://ccdev:ccdev@127.0.0.1:5432/ccdev` | PostgreSQL 连接 |
| `MEDIA_ROOT` | `../media`（相对 server/） | 媒体根目录 |
| `WEB_DIST` | `../web/dist` | 前端构建产物 |
| `DATA_DIR` | `../data` | 密钥等运行数据 |
| `APP_SECRET` | 自动生成并持久化 | 会话签名密钥 |
| `FFMPEG_BIN` | 自动探测 | ffmpeg 路径 |
| `FONT_PATH` | `/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc` | 样片文字字体（需中文字体） |

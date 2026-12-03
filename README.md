# Icarus

Icarus 是一个 QQ 群 Dota 2 数据分析机器人。它通过腾讯官方 QQ Bot SDK 接收消息，
使用 OpenDota 获取公开比赛数据，并以确定性规则生成本地化分析、高清 PNG 报告、
圈黑/圈白言论榜单和圈哥笑话。

当前生产形态已经迁移为 DeepSeek Harness：

- QQ 群由腾讯官方 `@tencent-connect/dsh-qqbot` 接入。
- 每个群拥有独立 DSH 会话和多轮上下文。
- Dota 查询和报告由 [dsh-plugin](dsh-plugin/index.mjs) 注册为原生工具。
- QQ 开放平台开启“接收所有消息”后，版本锁定适配器在 QQ SDK 的入站入口把每条群消息
  交给本地缓存与圈哥判定；未 @ 消息随后被原 mention gate 静默丢弃，不创建 Agent 回合。
- 配置的主人 OpenID 可越过意图门禁，并由主 Agent 识别为“主人”。
- 所有 Dota 分析工具都会生成 PNG，成功后立即结束本轮，QQ 只收到图片。
- 群聊和私聊使用无角色扮演的中性 Dota 数据助手提示词；运行规则以
  [dsh-profile/SOUL.MD](dsh-profile/SOUL.MD) 为唯一来源，由同步脚本生成 DSH prompt。

旧的命令机器人代码仍保留用于回滚和工具实现；旧 systemd 服务保持禁用。部署细节见 [DeepSeek Harness 部署](docs/DSH_DEPLOYMENT.md)。

## 功能

- 账号查询：Rank、MMR 估算、胜负、近期表现和英雄池。
- 生涯报告：历史胜率、年度活跃度、英雄强项/短板、分段适应、单排/五排差异和长期搭档。
- 搭档报告：高胜率/低胜率搭档、位置冲突、主力英雄池重合和样本量提示。
- 圈哥关系：以 Account ID `185012790` 为锚点判断圈白、圈黑、中立或无法判断；
  判定后固定输出一段锐评，最近表现和全局表现只评价目标账号本人。
- 圈哥言论档案：缓存所有群消息 30 秒，命中“圈”或“⭕”时把当前消息和前两条缓存消息
  交给无工具 Agent，记录圈黑/圈白、1–100 强度和发送者。
- 言论榜单：按本周、本月、今年统计圈黑榜和圈白榜，逐条展示用户与原始发言，输出
  Markdown 与 1600 像素宽 PNG。
- 自动榜单：周一、每月第一天、每年第一天 09:00 主动发送刚结束周期的对应榜单。
- 开播通知：圈哥（B 站 UID `4875349`）开播后，主动向 QQ 群发送直播标题和直播间链接。
- 战绩通知：Steam 高频检查圈哥新的排位和普通匹配对局，发现完赛后由 OpenDota 补齐详情，向 QQ 群推送胜负、英雄、KDA、时长和模式。
- Agent 能力说明包含开播自动通知；群消息包含 `@全体成员` 或 `@所有人` 时静默忽略。
- 管理员直接辱骂机器人时，只回复一句简短认错，不争辩、不解释且不调用工具。
- 比赛查询：结果、阵容、选手数据、经济/经验曲线和关键差距。
- 支持 Dota Account ID 和 SteamID64。
- 支持 OpenDota API Key、Mihomo HTTP/SOCKS5 代理和磁盘缓存。
- 支持可选 OpenAI 兼容 LLM；默认关闭，关闭时使用本地模板。
- 群白名单、仅 @ 回复门控、消息去重、请求限流和健康状态文件。

## 部署环境

生产已验证环境：

| 组件 | 版本或要求 |
| --- | --- |
| 操作系统 | Ubuntu 24.04 LTS x86_64 |
| Node.js | 推荐 `24.22.3`，最低 `22.5` |
| DeepSeek Harness | `@deepseek-ai/dsh@0.2.2-rc.5` |
| QQ 插件 | `@tencent-connect/dsh-qqbot@0.5.5` |
| QQ SDK | `@tencent-connect/qqbot-nodejs@1.0.6` |
| 进程管理 | systemd |
| 推荐规格 | 2 vCPU、1.5 GiB 内存、10 GiB 可用磁盘 |

运行要求：

- QQ 开放平台中已创建机器人，并取得 AppID 和 AppSecret。
- 机器人资料页开启“接收所有消息”；未开启时只能收到群内 `@机器人` 消息。
- 需要主动榜单时，开启机器人主动消息权限。
- 服务器可访问 `api.bot.qq.com`、QQ WebSocket 网关、OpenDota 和 DeepSeek API。
- 使用群消息缓存时无需开放公网 HTTP 端口；服务只需要出站 HTTPS/WSS。
- 如果需要通过代理访问 OpenDota 或 DeepSeek，可安装 Mihomo 或修改 systemd 代理配置。
- SQLite 需要 Node 内置的 `node:sqlite`，因此不能使用低于 Node 22.5 的版本。

## 配置

复制占位配置并填写：

```bash
cp config/config.example.json config/config.json
chmod 600 config/config.json
```

配置字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `qq.appId` | 是 | QQ 机器人 AppID |
| `qq.appSecret` | 是 | QQ 机器人 AppSecret |
| `qq.groupAllowlist` | 否 | 允许的 `group_openid`；空数组表示不限制 |
| `openDota.apiKey` | 否 | OpenDota Key；匿名模式可运行 |
| `openDota.proxyUrl` | 否 | Mihomo 的 HTTP 代理地址，如 `http://127.0.0.1:7890` |
| `openDota.proxyUsername` | 否 | 代理认证用户名 |
| `openDota.proxyPassword` | 否 | 代理认证密码 |
| `llm.*` | 否 | OpenAI 兼容接口配置；`enabled=false` 时不使用，`thinking` 可设为 `disabled` |

也可通过环境变量 `CONFIG_PATH` 指定配置文件位置。

## 本地运行

```bash
npm install
cp config/config.example.json config/config.json
npm run build
npm start
```

健康检查：

```bash
npm test
npm run check
npm run smoke:opendota
cat data/health.json
```

OpenDota 联调可通过 `OPENDOTA_PROXY_URL`、`HTTPS_PROXY` 或 `HTTP_PROXY` 传入 Mihomo HTTP 代理。

## 群内使用

```text
@机器人 /bot-help
@机器人 /bot-me
@机器人 分析账号 70388657 最近五局
@机器人 看看比赛 9102627872，为什么天辉赢了
@机器人 给账号 70388657 生成一份完整报告
```

原生斜杠命令由 QQ 插件直接处理；自然语言请求由 DSH Agent 处理。
群聊 `@机器人` 触发自然语言请求时，网关会先立即被动回复“已经接收到消息，正在处理，请稍后”（不带 `@`），
待工具与模型处理完成后再推送最终文本或长图结果（`@全体成员` 与原生斜杠命令不触发该提示）。
群聊 Agent 完成后的最终回复会自动 `@` 发起人：纯文本结果在首条 Markdown 消息带 `@`；
发图后紧跟文本的结果（如按需圈榜 PNG 后的圈评提示）只在该文本消息带 `@`；
单纯发图的结果（如玩家/生涯/搭档/比赛报告长图）在发图完成后紧接着补发一条纯 `@` 文本；
私聊与定时主动推送不带 `@`。
账号和比赛分析会自动生成 PNG，并在本轮回复后发送。

生涯和搭档请求示例：

```text
@机器人 给账号 70388657 做一份完整生涯报告
@机器人 看看 70388657 的圈黑圈白和队友位置冲突
@机器人 分析账号 163266648 最近表现和整体水平
@机器人 看看本周的圈黑榜和圈白榜
@机器人 生成本月圈子榜
@机器人 看看全部历史圈总榜
@机器人 根据本周圈黑圈白 Top 10 来个圈哥笑话
@机器人 圈评
@机器人 给我圈榜人工评审网页
```

圈哥笑话默认参考今年已有的圈黑、圈白各最多 10 条言论（今年尚无记录时自动回退全部历史），
也可以指定本周、本月或全部历史。生成的是虚构 Dota 群聊短梗。工具直接加载 MIT 许可的
[writing-humorous-content](dsh-plugin/skills/vendor/writing-humorous-content/SKILL.md) 原版
skill 和完整 playbook：先打散本群 Top 10 素材顺序，按不同 Dota 行为域与幽默机制生成结构化
候选，经相似度与近期角度去重后再结合本群素材编辑为一个成品，主 Agent 原样输出，不做二次润色。
不会把群里的评价当作真实战绩或点名发言群友。

圈榜人工评审在独立网页完成，QQ 只返回一条群专属入口链接。群友首次进入时填写群内
昵称；页面支持周期和分类筛选、列表评审、逐条评审及快捷键。同一昵称在同群内不能重复，
同一评审身份再次评分会覆盖自己的上一票；多人评分取平均作为实际分数，没有人工票时
回退 Agent 分数。详见 [圈榜人工评审网页](docs/CIRCLE_REVIEW_WEB.md)。

当前生产网页直接使用公网地址 `http://39.107.141.167`。页面和 API 由
`qq-dota-circle-review.service` 提供；Nginx 不需要启用。

每次按需或定时发送圈榜时，PNG 后都会同步发送一条固定圈评提示：

```text
别只看榜，来“圈评”打几分。多人评分取平均，没人打分才用 Agent 分。一起把圈榜打准：<群专属评审链接>
```

## 自动榜单

`qq-dota-circle-report.timer` 每天 09:00（Asia/Shanghai）检查一次：

- 周一发送上一周的“圈周榜”
- 每月 1 日发送上一个月的“圈月榜”
- 每年 1 月 1 日发送上一年的“圈年榜”

定时任务通过 SQLite `scheduled_delivery` 表保证每个群、每个周期只发送一次。它独立于 QQ
消息入站和 `requireMention: true` 门控，不会让机器人在群友聊天时逐条回复。
QQ 机器人资料页还必须允许主动消息，否则发送会失败且不会标记为已发送。

## 开播通知

`qq-dota-bilibili-live.timer` 每分钟直接请求 B 站公开直播接口，检查圈哥 UID
`4875349` 的直播状态。首次发现新一场开播时，机器人向已建立 DSH 会话的 QQ 群发送：

```text
圈哥开播了！
直播标题：<直播间标题>
直播间：https://live.bilibili.com/<room_id>
```

开播场次按房间和 B 站开播时间去重，同一场不会每分钟重复发送；检测到停播后，下一场
会重新通知。投递状态保存在 `data/bilibili-live/state.json`，只有 QQ 发送成功后才记录
已通知，失败时下一分钟自动重试。需要用单个群接收时，在 `/etc/qq-dota-dsh.env` 设置
`BILIBILI_QQ_GROUP_OPENID=<group_openid>`。

这里不依赖 B 站开放平台长连或 Webhook：官方直播实时能力要求开发者权限、主播授权，
并单独报备审核；对单个 UID 来说，每分钟一次的小型公开接口请求更简单，也不需要常驻
连接、心跳和公网回调端点。

本地只检查直播状态、不发群消息：

```bash
npm run build
npm run check:bilibili
```

主人 OpenID 获取：

```text
@机器人 /bot-me
```

QQ 官方群事件返回成员 OpenID，不是数字 QQ 号。

## 圈哥战绩通知

`qq-dota-circle-matches.service` 常驻运行，默认每 10 秒调用一次 Steam Web API
`GetMatchHistory`，账号为 `185012790`。Steam 发现新局时同时保存 `match_id` 和
`match_seq_num`；补详情时优先调用 Steam `GetMatchHistoryBySequenceNum` 获取胜负、英雄、
KDA、时长和模式，并严格校验比赛 ID 与圈哥账号。由于 Steam 的 `GetMatchDetails` 自 7.36
起持续返回 HTTP 500，OpenDota 仅作为 Steam 序列详情不可用时的降级路径，最后再尝试玩家
`recentMatches`。这种分工仍不会在高频发现阶段消耗 OpenDota 查询额度。
只推送大厅类型为排位（`lobby_type=7`）和普通匹配（`lobby_type=0`）的新对局；自定义、
组队、战队及其他非普通匹配大厅只记录为已观察，不创建待投递记录。

```text
【圈哥战绩】负
英雄：瘟疫法师
KDA：6/11/16
时长：43分16秒
模式：全英雄选择（排位）
结束：2026/11/29 21:15
比赛：https://www.opendota.com/matches/9110493237

这把主打一个重在参与，输赢交给天意，人头交给对面。
```

最后一句结合胜负、KDA、时长、伤害/推塔、队内排名和连胜连败战局画像，优先调用
`deepseek-flash`（复用 `DEEPSEEK_API_KEY` 与 `DOTA_CLASSIFIER_*`，4 秒超时，可设
`CIRCLE_MATCH_LLM_COMMENT=0` 关闭）生成 1 句简短有梗的 Dota 阴阳短评；若接口超时、未配置
或校验不通过，则无缝回退到本地 20 类战局梗库（含 3–4 / 5–7 / 8+ 连胜连败及连胜连败终结
阶梯情绪）并避开最近 5 条重复句。文案只谈本局 Dota 表现，不涉及外貌、家人、现实生活或队友身份。

首次启用会把当前可见比赛建立为基线，不会补推历史。状态保存在
`data/circle-matches/state.json`；每场比赛按 `match_id` 去重，QQ 发送失败时保留待投递
记录并自动重试。新对局会先查 OpenDota 比赛详情，缺失时回退到玩家 `recentMatches`；
仍未入库时先发送一次短提示“圈哥本局已结束，详情暂未获取，获取后会在群内补发。”，
之后指数退避，最长每 5 分钟重试，不会丢弃通知。详情补齐后再发送完整战绩。
每次补齐详情都会在 journal 记录
`endToSteamDetectedMs`、`steamToOpenDotaDetailMs` 和 `endToOpenDotaDetailMs`，
分别表示“比赛结束到 Steam 发现”“Steam 发现到 OpenDota 可用”“比赛结束到 OpenDota 可用”。

Steam Key 只从 `/etc/qq-dota-dsh.env` 的 `STEAM_API_KEY` 读取，不写入仓库和状态文件。
Steam 请求的代理单独使用 `STEAM_PROXY_URL`，不会复用 `DOTA_PROXY_URL`；直连 Steam
不稳定时，应让二者指向同一个本机 Mihomo。当前生产环境显式经过本机代理，避免 CDN
直连抖动阻断高频发现和待补发详情处理。
需要指定单个群时设置 `CIRCLE_MATCH_QQ_GROUP_OPENID=<group_openid>`。默认轮询间隔为
10 秒，约 8,640 次/天，低于 Steam 每天 100,000 次的条款额度；最低允许 5 秒。1 QPS
虽然理论上仍在日额度内，但没有实际收益，且容易触发短期限流。

本地只执行一轮检查、不发 QQ 消息：

```bash
npm run build
npm run check:matches
```

部署前需要测量真实两源时差时，运行影子观察。它会持续写入独立的
`data/circle-matches/shadow-state.json`，不读取或发送 QQ 群消息，只记录上述三个延迟指标：

```bash
npm run shadow:matches
```

## 数据说明

数据来自 OpenDota。OpenDota 是社区服务，原始数据来自 Valve WebAPI 并包含回放解析结果，不等同于 Valve 官方 SLA。输出会标记缓存时间和解析状态。

群消息、周期聚合、重试队列和主动发送状态统一保存在
`data/circle-watch/circle-watch.sqlite`，启用 WAL 模式。普通消息在 30 秒后失效。
命中 `@机器人` 的消息不进入短期缓存、言论判定或人工评审池。
缓存按稳定 `group_openid` 隔离；DSH Session 重置后仍会归入同一个群。
周、月、年和全部历史分别维护圈黑、圈白、中立及无关各 Top 20 动态结构，并保留每条
记录的 Agent 分数和判断理由；公开榜单仍只展示去重后的圈黑/圈白 Top 10。每个发送者的
原始发言频次继续单独维护。人工票存入独立表，实际分数优先取人工平均，没有人工票时才
使用 Agent 分数；公开榜单不展示分值。
新言论评分时会读取当前群圈黑、圈白总榜各 Top 10 的正文和分数作为强度锚点，
用于减少短句、上下文和群聊语气造成的分数漂移；锚点不会展示给群成员。
旧版 `message-cache.json`、`circle-opinions.jsonl` 等文件会在首次启动时自动迁移为
带 `.migrated-*` 后缀的备份，不再作为运行时数据源。旧 SQLite 全文表会在首启迁移前
生成 `circle-watch.sqlite.pre-aggregate-*` 备份，回放聚合后移除并执行 `VACUUM`。
Top 20 版本首次启动时还会从该备份补回历史候选，不重复累计发送者频次。没有迁移前
全文备份的旧数据无法恢复已被淘汰的候选正文。

QQ 官方 v2 群事件目前只公开 `GROUP_MESSAGE_CREATE` 和 `GROUP_AT_MESSAGE_CREATE`，
没有群消息撤回通知。本功能不处理撤回。

## 生产部署

生产入口使用 DeepSeek Harness。以下路径与当前 systemd unit 一致；部署到其他路径时，
同步修改 unit 和命令中的路径。

### 1. 创建用户与目录

```bash
sudo useradd --system --create-home \
  --home-dir /var/lib/qq-dota-agent \
  --shell /usr/sbin/nologin qqdota
sudo install -d -o qqdota -g qqdota \
  /opt/qq-dota-agent \
  /opt/qq-dota-dsh \
  /var/lib/qq-dota-agent

sudo git clone git@github.com:tjyst123/Icarus.git /opt/qq-dota-agent
sudo chown -R qqdota:qqdota /opt/qq-dota-agent
cd /opt/qq-dota-agent
```

安装 Node.js `24.22.3`。systemd unit 默认从
`/opt/node-v24.22.3-linux-x64/bin/node` 启动；如果使用其他安装路径，需要同时修改
`deploy/qq-dota-dsh.service`、`deploy/qq-dota-circle-review.service` 和
`deploy/qq-dota-circle-report.service`。

### 2. 安装依赖并构建

```bash
sudo -u qqdota bash -lc \
  'cd /opt/qq-dota-agent && npm ci && npm run check && npm run build'
sudo -u qqdota bash -lc \
  'cd /opt/qq-dota-agent/dsh-plugin && npm ci --omit=dev'
```

### 3. 安装 DeepSeek Harness

```bash
sudo -u qqdota bash -lc '
  cd /opt/qq-dota-dsh &&
  npm init -y &&
  npm install --save-exact @deepseek-ai/dsh@0.2.2-rc.5
'
```

创建 QQ 插件 profile，并安装本项目插件：

```bash
NODE_BIN=/opt/node-v24.22.3-linux-x64/bin/node
DSH_BIN=/opt/qq-dota-dsh/node_modules/@deepseek-ai/dsh/lib/bin.js
DSH_HOME=/opt/qq-dota-dsh/home

sudo -u qqdota env HOME=/var/lib/qq-dota-agent DSH_HOME="$DSH_HOME" \
  "$NODE_BIN" "$DSH_BIN" plugin --profile qqbot add \
  @tencent-connect/dsh-qqbot@0.5.5

sudo -u qqdota env HOME=/var/lib/qq-dota-agent DSH_HOME="$DSH_HOME" \
  "$NODE_BIN" "$DSH_BIN" plugin --profile qqbot add \
  -w file:/opt/qq-dota-agent/dsh-plugin

sudo install -o qqdota -g qqdota -m 600 \
  /opt/qq-dota-agent/dsh-profile/cordis.patch.yml \
  /opt/qq-dota-dsh/home/profiles/qqbot/cordis.patch.yml
```

### 4. 配置环境变量

真实凭证只放在服务器上的 `/etc/qq-dota-dsh.env`，不要提交到 Git。仓库中的
`deploy/qq-dota-dsh.env.example` 只包含变量名和安全占位符。

```bash
sudo cp deploy/qq-dota-dsh.env.example /etc/qq-dota-dsh.env
sudo chmod 640 /etc/qq-dota-dsh.env
sudo chown root:qqdota /etc/qq-dota-dsh.env
sudo editor /etc/qq-dota-dsh.env
```

至少填写：

| 变量 | 用途 |
| --- | --- |
| `QQBOT_APPID` | QQ 机器人 AppID |
| `QQBOT_SECRET` | QQ 机器人 AppSecret |
| `DEEPSEEK_API_KEY` | 主 Agent 和言论判定的 DeepSeek Key |
| `DEEPSEEK_BASE_URL` | DSH 使用的 DeepSeek Anthropic 兼容地址 |
| `DOTA_CLASSIFIER_BASE_URL` | 意图分类器使用的 Chat Completions 地址 |
| `QQBOT_MASTER_OPENIDS` | 管理员成员 OpenID，多个值使用英文逗号分隔 |

如果通过 Mihomo 访问外部服务，再按实际端口填写 `DOTA_PROXY_URL`。如果服务器不使用
Mihomo，需要移除 `deploy/qq-dota-dsh.service` 中的 `After`、`Wants` 和 `Requires`
对 `mihomo.service` 的依赖。

同时创建运行配置：

```bash
sudo -u qqdota cp config/config.example.json config/config.json
sudo chmod 600 config/config.json
sudo -u qqdota editor config/config.json
```

该文件中的 QQ 凭据用于插件自身加载配置；DSH 的 QQ 连接仍读取环境变量。不要将真实
`config/config.json`、`.env`、代理密码或 OpenID 写入 README、Issue、日志或提交。

### 5. 应用 QQ 入站补丁

版本锁定补丁用于在 mention gate 前缓存全量群消息：

```bash
sudo -u qqdota /opt/node-v24.22.3-linux-x64/bin/node \
  /opt/qq-dota-agent/scripts/patch-dsh-qqbot.mjs \
  --package /opt/qq-dota-dsh/home/profiles/qqbot/node_modules/@tencent-connect/dsh-qqbot

sudo -u qqdota /opt/node-v24.22.3-linux-x64/bin/node \
  /opt/qq-dota-agent/scripts/patch-dsh-qqbot.mjs \
  --package /opt/qq-dota-dsh/home/profiles/qqbot/node_modules/@tencent-connect/dsh-qqbot \
  --check
```

补丁只适配 `@tencent-connect/dsh-qqbot@0.5.5` 和
`@tencent-connect/qqbot-nodejs@1.0.6`。升级任一依赖后必须先复核上游入站结构并重跑测试。

### 6. 安装 systemd 服务

```bash
sudo cp deploy/qq-dota-dsh.service /etc/systemd/system/
sudo cp deploy/qq-dota-circle-report.service /etc/systemd/system/
sudo cp deploy/qq-dota-circle-report.timer /etc/systemd/system/
sudo cp deploy/qq-dota-bilibili-live.service /etc/systemd/system/
sudo cp deploy/qq-dota-bilibili-live.timer /etc/systemd/system/
sudo cp deploy/qq-dota-circle-matches.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now qq-dota-dsh.service
sudo systemctl enable --now qq-dota-circle-report.timer
sudo systemctl enable --now qq-dota-bilibili-live.timer
sudo systemctl enable --now qq-dota-circle-matches.service
```

主服务使用 WebSocket 出站连接，不需要开放入站 HTTP 端口。安全组只应开放受限来源的
SSH。运行数据保存在 `/opt/qq-dota-agent/data`，SQLite 使用 WAL 模式。

### 7. 验证

```bash
systemctl status qq-dota-dsh.service
systemctl status qq-dota-circle-report.timer
systemctl status qq-dota-bilibili-live.timer
journalctl -u qq-dota-dsh.service -n 200 --no-pager
sudo -u qqdota test -r /etc/qq-dota-dsh.env && echo env-ok
```

然后在群内依次验证：

```text
@机器人 你是谁
@机器人 看看本周圈黑榜和圈白榜
@机器人 根据本周圈黑圈白 Top 10 来个圈哥笑话
@机器人 圈评
@机器人 给我圈榜人工评审网页
```

未 `@` 的群消息只能进入缓存和言论判定，不应收到逐条回复。

### Docker 部署

仓库仍保留旧的命令机器人 Docker 方式，用于本地验证或回滚：

```bash
cp config/config.example.json config/config.json
chmod 600 config/config.json
docker compose up -d --build
docker compose logs -f --tail=200
```

Docker 容器内的 `127.0.0.1` 指向容器自身。通过 Mihomo 访问 OpenDota 时，应在
`openDota.proxyUrl` 中使用宿主机网关地址，或直接使用宿主机进程部署。完整说明见
[传统部署](docs/DEPLOYMENT.md)和[DeepSeek Harness 部署](docs/DSH_DEPLOYMENT.md)。

## 更新提示词

修改 [dsh-profile/SOUL.MD](dsh-profile/SOUL.MD) 后执行：

```bash
npm run sync:persona
npm run check:persona
```

`sync:persona` 会把同一份角色正文同步到 DSH profile 的群聊和私聊 prompt，并保留
QQ 群身份识别、Dota 工具调用和 PNG 交付规则。部署时更新
[dsh-profile/cordis.patch.yml](dsh-profile/cordis.patch.yml) 并重启 `qq-dota-dsh.service`。

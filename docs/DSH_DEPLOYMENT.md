# DeepSeek Harness 部署

QQ 群对话由 DeepSeek Harness 和腾讯官方 `@tencent-connect/dsh-qqbot` 承载。Dota 数据和分析能力由本地 DSH 插件提供，不再由原来的命令机器人承担。

## 组件

```text
QQ 群
  -> @tencent-connect/dsh-qqbot
  -> DSH qqbot profile
  -> qq-dota-agent DSH 插件
  -> 群消息缓存 / 圈哥言论 Agent / OpenDota 分析
  -> 榜单与 PNG 报告
```

服务器目录：

| 路径 | 用途 |
| --- | --- |
| `/opt/qq-dota-dsh` | DSH 原生运行时与依赖 |
| `/opt/qq-dota-dsh/home` | DSH profile、会话和本地状态 |
| `/opt/qq-dota-agent` | Dota 核心代码、缓存和报告 |
| `/opt/qq-dota-agent/dsh-plugin` | Dota DSH 插件 |
| `/etc/qq-dota-dsh.env` | QQ、DeepSeek、代理等运行凭据 |

凭据变量模板见 [qq-dota-dsh.env.example](../deploy/qq-dota-dsh.env.example)。DSH 的 DeepSeek provider 使用 Messages 接口，因此 `DEEPSEEK_BASE_URL` 必须是 `https://api.deepseek.com/anthropic`；意图分类器使用 Chat Completions，单独使用 `DOTA_CLASSIFIER_BASE_URL=https://api.deepseek.com`。

## DSH Profile

远程 profile 为 `/opt/qq-dota-dsh/home/profiles/qqbot`，仓库中的 [cordis.patch.yml](../dsh-profile/cordis.patch.yml) 是该 profile 的版本化副本。

关键设置：

- Provider：`deepseek-official`
- Model：`deepseek-flash`
- `requireMention: true`。版本锁定适配器在 QQ SDK `handleInboundMessage` 中缓存全量
  群消息，未 @ 消息随后由原 mention gate 静默停止，不进入 Agent
- 每群独立 DSH Session
- 群历史 10 条，闲置 30 分钟回收
- 关闭 shell、文件、Web、子 Agent 和工作流工具
- 群消息不流式，私聊可流式
- 群聊和私聊统一使用 `dsh-profile/SOUL.MD` 中的中性 Dota 助手提示词，不进行角色扮演
- 管理员 OpenID 可通过 `QQBOT_MASTER_OPENIDS` 配置，跳过意图门禁并注入可信管理员标记
- Dota 数据分析工具成功后调用 `concludeTurn()` 结束本轮，QQ 只收到自动生成的 PNG；
  圈哥笑话是例外，直接输出文本

助手基础提示词只在 `dsh-profile/SOUL.MD` 维护。修改后运行 `npm run sync:persona`，将同一份
正文与宿主工作边界同步到 `groupPrompt` 和 `directPrompt`；`npm run check:persona`
会拒绝未同步的配置。

## 意图门禁

`dsh-plugin/index.mjs` 注册 `agent/pre-step`：

1. 明确 Dota 关键词或 ID 直接放行。
2. 活跃 Dota 会话中的强上下文追问直接放行。
3. 其他消息通过一次无工具、关闭 thinking 的 `deepseek-flash` 分类。
4. 无关消息在模型请求和工具调用前拒绝。
5. “你是谁”“能做什么”等身份或能力询问直接放行，由主 Agent 用预设人格回答。
群消息缓存和圈哥言论判定不放在 `agent/pre-step`。它们由下列 `dsh-qqbot` 入站事件
完成，后续 @ 消息才继续进入上述意图门禁。

规则不会绕过主 Agent，但 `agent/pre-step` 拒绝后不会创建 step、不会调用主模型，也不会调用 Dota 工具。

QQ 官方群事件返回的是成员 OpenID，不是 QQ 号。需要先在群内发送 `/bot-me`，
再把显示出的成员 OpenID 填入 `QQBOT_MASTER_OPENIDS`。`QQBOT_MASTER_QQ_IDS`
只用于平台确实返回数字 QQ 号的兼容场景，不能替代 OpenID 映射。

私聊访问已收紧为 `c2cMode=allowlist`，因此非主人无法通过私聊调用 `/bot-me`。
第三方 QQ 插件只为圈哥言论档案增加一个版本锁定的入站事件补丁；群聊内 `/bot-me`
仍可被群成员调用，这是当前上游插件缺少命令级访问控制时的已知限制。

主人消息会跳过分类器，并在当前用户消息末尾附加内部可信标记，主 Agent 据此识别“主人”。
该标记只由 `agent/pre-step` 生成，用户正文中的同名文本会被过滤。

## Dota 工具

- `dota_player_overview`
- `dota_player_career`
- `dota_peer_circle`
- `dota_match_overview`
- `dota_request_parse`
- `dota_render_report`
- `dota_circle_rankings`

玩家速览、生涯、搭档和比赛工具都使用本地 SVG 模板和 Resvg 生成 1600 像素宽的高清 PNG。
DSH 插件监听 `tools/result`，把图片作为
`deliverables/presented` 在轮末自动发送，不依赖模型记得调用 `qqbot_send_file`。
分析成功后工具标记当前轮结束，因此模型不会继续生成文字说明。

生涯与搭档能力来自用户提供的两个 Dota 分析 Skill，但已改写为 TypeScript 分析层和
DSH 原生工具，不执行 Skill 中的 Bash/Perl 脚本。`dota_peer_circle` 默认只深挖 12 名
搭档，避免原工具分析 200 人时产生数百次 OpenDota 请求；位置表是解释性启发式，
胜率和样本量仍是主判断依据。

所有玩家、生涯和搭档报告都以圈哥 Account ID `185012790` 为锚点。与圈哥同队胜率
`>=55%` 为圈白，`<45%` 为圈黑，中间为中立；没有同队样本时显示“无法判断”。
报告固定按“圈白/圈黑判定 → 锐评 → 最近表现 → 全局表现”组织。锐评只出现一次；
最近和全局表现只分析目标账号本人。圈白评价以赞美为主，圈黑评价直接指出数据问题，
但不做人身攻击或故意失误推断。

## 群消息缓存与圈子榜

QQ 开放平台必须在机器人资料页或开发配置中开启“接收所有消息”。开启后平台发送
`GROUP_MESSAGE_CREATE`，未 @ 机器人的群消息也会到达 DSH。仅改本地配置而不开启
平台全量消息开关，仍只会收到 `@` 事件。

仓库的版本锁定补丁同时适配 `@tencent-connect/dsh-qqbot@0.5.5` 和
`@tencent-connect/qqbot-nodejs@1.0.6`。实际入站桥接位于 SDK 已确认执行的
`handleInboundMessage`，通过进程内 `qq-dota.circle-watch.ingest` 调用本地插件；
随后继续原 DSH 中间件链。即使缓存或判定失败，桥接也只记录告警，不改变 QQ 消息
原有回复路径。middleware 事件保留为兼容回退。

运行数据位于 `/opt/qq-dota-agent/data/circle-watch/circle-watch.sqlite`，使用 WAL、
`busy_timeout` 和按群/时间/方向建立的索引。周、月、年和全部历史分别维护圈黑/圈白
Top 10 动态结构，并按发送者维护原始发言频次；消息缓存、失败重试和自动发送状态分别
存放在对应表中。普通消息 TTL 为 30 秒，最近判定消息 ID 保留 7 天用于重复投递去重。
旧 JSON/JSONL 在首次启动时自动导入，原文件重命名为 `.migrated-*` 保留。
缓存以稳定 `group_openid` 隔离。插件会从 `QQBOT_DATA_DIR` 或 qqdota 家目录下的
`.dsh-qqbot/model-prefs.json` 反查当前 DSH Session；不同路径部署可显式设置
`DOTA_QQBOT_DATA_DIR=/var/lib/qq-dota-agent/.dsh-qqbot`。这样 `/new` 重置 DSH Session
后，同一群的上下文和榜单仍能延续。

关键词是正文中的“圈”或“⭕”；榜单查询本身不再作为一条言论二次分析。判定输出
`white`、`black`、`neutral` 或 `unrelated`，强度为 1–100。存储分数为正值表示圈白，
负值表示圈黑，0 表示中立或无关。周榜以 Asia/Shanghai 时区周一 00:00 为起点，月榜和
年榜同理；榜单按言论原发送时间归期，不按分类完成时间归期。

榜单逐条展示去重后的圈白或圈黑 Top 10，包含用户、原文和发送时间，不展示分值。
判定强度只作为列表排序依据。发言频次使用周期内全部原始记录，不做复读去重，也不受
Top 10 限制；因此“发言最多”反映完整周期频次。

每次“圈”关键词判定前，插件会读取当前群圈黑、圈白总榜各 Top 10 的正文和分数，
作为评分锚点注入无工具判定请求。模型以同方向锚点校准 1–100 的强度，锚点内容仍按
不可信数据处理，不会展示给群成员。

旧 SQLite `circle_opinions` 全文表会在首次启动时先备份为
`circle-watch.sqlite.pre-aggregate-*`，再回放生成周期聚合、删除全文表并执行 `VACUUM`。

长期数据只剩三类：

| 表 | 内容 |
| --- | --- |
| `circle_period_boards` | 每个群、周期、立场最多 10 条去重言论 |
| `circle_period_speakers` | 每个群、周期、立场、发送者的原始条数和最近昵称 |
| `circle_recent_opinions` | 最近 7 天已处理消息 ID，用于重复投递幂等 |

普通消息正文只在 `message_cache` 中保留 30 秒；分类失败消息进入重试队列，不进入榜单聚合。

群成员可要求生成：

```text
@机器人 看看本周圈黑榜
@机器人 生成本月圈白榜
@机器人 今年圈子榜
@机器人 看看全部历史圈总榜
@机器人 根据今年圈黑圈白 Top 10 来个圈哥笑话
```

圈哥笑话通过 `dota_circle_joke` 读取当前群的圈黑、圈白各最多 10 条言论，再由当前主
Agent 生成 150–300 字的虚构 Dota 群聊段子。默认使用今年已有记录，也可以指定本周或
本月。该功能只输出文本，不生成 PNG；素材和分值不会展示给群成员。

## 定时主动榜单

`deploy/qq-dota-circle-report.service` 与 `.timer` 构成一个独立 `oneshot` 任务。
每天 09:00 按 Asia/Shanghai 日历检查：

- 周一：发送上一周“圈周榜”
- 每月 1 日：发送上一个月“圈月榜”
- 每年 1 月 1 日：发送上一年“圈年榜”

任务通过 SQLite `scheduled_delivery` 表按群、周期去重。它不挂接
QQ 消息入站，不修改 mention gate，因此不会导致每条群消息都触发回复。发送前会检查
目标群 `allow_proactive_msg=true`；未开启主动消息时任务失败且不会标记为已发送。

安装和检查：

```bash
sudo cp deploy/qq-dota-circle-report.service /etc/systemd/system/
sudo cp deploy/qq-dota-circle-report.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now qq-dota-circle-report.timer
systemctl list-timers qq-dota-circle-report.timer
sudo -u qqdota env DOTA_AGENT_ROOT=/opt/qq-dota-agent \
  DOTA_QQBOT_DATA_DIR=/var/lib/qq-dota-agent/.dsh-qqbot \
  /opt/node-v24.22.3-linux-x64/bin/node \
  /opt/qq-dota-agent/scripts/send-circle-ranking.mjs \
  --period week --previous --dry-run
```

撤回不在当前功能范围内。QQ 官方 v2 群事件列表没有撤回通知。

## 服务

安装版本化 unit：

```bash
sudo cp deploy/qq-dota-dsh.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now qq-dota-dsh.service
```

检查：

```bash
systemctl status qq-dota-dsh.service
journalctl -u qq-dota-dsh.service -f
free -h
```

运行期数据必须由 `qqdota` 用户持有。不要以 root 身份并使用生产
`DSH_HOME=/opt/qq-dota-dsh/home` 启动 headless 或其他 DSH profile；root 创建的
`sessions/--root--`（目录权限 `0700`）会使服务无法扫描会话目录，群消息在
`manager.getOrCreate()` 阶段失败并收到固定异常提示。

排查与修复所有权：

```bash
sudo find /opt/qq-dota-dsh/home/sessions /opt/qq-dota-dsh/home/storages \
  -xdev ! -user qqdota -exec chown qqdota:qqdota {} +
sudo systemctl restart qq-dota-dsh.service
```

旧服务 `qq-dota-agent.service` 保持 disabled，避免两个进程争抢同一个 QQ AppID。

## 更新

更新 `dsh-plugin` 后必须重新安装到 profile，并重新应用版本锁定的 QQ 插件入站补丁：

```bash
sudo -u qqdota env DSH_HOME=/opt/qq-dota-dsh/home \
  /opt/node-v24.22.3-linux-x64/bin/node \
  /opt/qq-dota-dsh/node_modules/@deepseek-ai/dsh/lib/bin.js \
  plugin --profile qqbot add -w file:/opt/qq-dota-agent/dsh-plugin
sudo -u qqdota /opt/node-v24.22.3-linux-x64/bin/node \
  /opt/qq-dota-agent/scripts/patch-dsh-qqbot.mjs \
  --package /opt/qq-dota-dsh/home/profiles/qqbot/node_modules/@tencent-connect/dsh-qqbot
sudo -u qqdota /opt/node-v24.22.3-linux-x64/bin/node \
  /opt/qq-dota-agent/scripts/patch-dsh-qqbot.mjs \
  --package /opt/qq-dota-dsh/home/profiles/qqbot/node_modules/@tencent-connect/dsh-qqbot \
  --check
sudo systemctl restart qq-dota-dsh.service
```

重新安装或升级 `@tencent-connect/dsh-qqbot` 或其 `qqbot-nodejs` 依赖会覆盖补丁。
当前适配器只接受 `0.5.5` / `1.0.6`，其他版本会在写入前失败，必须先复核上游
入站和中间件结构再更新补丁和测试。
更新 `cordis.patch.yml` 或人格正文同步结果后重启服务即可。

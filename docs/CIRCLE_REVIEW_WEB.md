# 圈榜人工评审网页

## 目的

人工评分在独立网页完成，避免在 QQ 群逐条输出评审清单。QQ 聊天只负责按需返回一次群专属
入口链接，浏览、筛选、逐条评分和多人结果都在浏览器中处理。

生产入口：`http://39.107.141.167`。

群友发送 `@机器人 圈评` 或 `@机器人 给我圈榜人工评审网页` 都会进入同一能力。
“圈评”会被识别为评审入口请求，不会作为圈哥言论写入分析缓存。

所有 `@机器人` 的发言都在入站边界跳过，不进入短期缓存、圈榜候选或人工评审池；只有
未 `@` 的群消息参与后台缓存和圈哥言论判定。

## 身份方案

当前采用轻量昵称登录：

- 群专属邀请链接对应一个 `group_openid`，但页面和 API 不返回群 OpenID。
- 首次进入链接时填写 2–20 个字符的昵称，同一群内昵称唯一。
- 服务端创建随机评审者 ID 和不透明会话令牌；浏览器只保存 HttpOnly 会话 Cookie。
- 同一浏览器刷新或再次打开链接仍使用原评审身份；每次提交会覆盖自己的上一票。
- 清除 Cookie 或更换昵称会产生新的评审身份。昵称登录不等同于可信 QQ 身份认证。

没有接入 QQ 登录，因为网页 QQ 登录属于 QQ 互联 OAuth，与 QQ 机器人 AppID 不是同一套
接入流程。官方要求单独创建网站应用、配置已备案域名和回调地址并提交审核，不符合本次
“轻量接入”的条件。

官方依据：

- [QQ 互联网站审核规范](https://wiki.connect.qq.com/%e7%bd%91%e7%ab%99%e5%ae%a1%e6%a0%b8%e8%a7%84%e8%8c%83/)
- [QQ 互联回调地址规范](https://wiki.connect.qq.com/%e5%9b%9e%e8%b0%83%e5%9c%b0%e5%9d%80%e5%b8%b8%e8%a7%81%e9%97%ae%e9%a2%98%e5%8f%8a%e4%bf%ae%e6%94%b9%e6%96%b9%e6%b3%95/)
- [QQ 机器人用户信息接口](https://bot.q.qq.com/wiki/develop/api-v2/openapi/user/model.html)

## 周期和分数

网页支持本周、上一周、本月、上一月、今年、去年和全部历史。每个周期可筛选圈黑、圈白、
中立及无关记录，并提供列表与逐条评审两种模式。

人工评分范围是 `-100` 到 `100`：

- 圈白使用正分，圈黑使用负分。
- 中立和无关可按与圈哥的相关程度评分。
- 同一评审者的新票覆盖旧票。
- 有人工票时，实际分数是所有人工票的算术平均。
- 没有人工票时，实际分数继续使用 Agent 分数。

公开圈榜仍然只展示圈黑、圈白 Top 10；中立及无关只进入网页评审池。

## 本地运行

构建并启动：

```bash
npm run build
CIRCLE_REVIEW_BASE_URL=http://127.0.0.1:8787 npm run review:web
```

生成群邀请链接：

```bash
npm run review:invite -- \
  --base-url http://127.0.0.1:8787 \
  --days 180
```

数据库中只有一个群时可省略 `--group`；有多个群时显式传入 `--group <group_openid>`。

## 生产部署

当前生产直接使用公网 IP `39.107.141.167` 的 HTTP 80 端口，不要求域名。systemd unit
授予服务仅绑定低端口所需的 `CAP_NET_BIND_SERVICE` 能力，Node 服务直接监听 80 端口。
示例见：

- `deploy/qq-dota-circle-review.service`
- `deploy/qq-dota-circle-review.env.example`

安装：

```bash
sudo cp deploy/qq-dota-circle-review.service /etc/systemd/system/
sudo cp deploy/qq-dota-circle-review.env.example /etc/qq-dota-circle-review.env
sudo chmod 600 /etc/qq-dota-circle-review.env
sudo systemctl daemon-reload
sudo systemctl enable --now qq-dota-circle-review.service
```

将环境文件中的 `CIRCLE_REVIEW_BASE_URL` 设置为 `http://39.107.141.167`。DSH 机器人的
同一环境变量也必须指向该地址，聊天中的 `dota_circle_review_link` 工具才能生成可访问
链接。由于没有域名和证书，浏览器地址栏会显示普通 HTTP；邀请链接应只在目标群内传播。

## 接口边界

- `GET /r/<invite>`：打开群专属入口并显示昵称登录。
- `POST /api/join`：昵称注册并建立不透明浏览器会话。
- `GET /api/reviews`：按周期读取全部留存记录和当前评审者的投票。
- `POST /api/scores`：保存当前评审者的一条评分。
- `GET /health`：无认证健康检查。

邀请令牌只以 SHA-256 哈希形式写入 SQLite；会话 Cookie 使用 `HttpOnly`、`SameSite=Lax`
和生产环境 `Secure`。所有页面带 CSP、禁止 iframe、禁止跨站 POST 和 MIME 嗅探。

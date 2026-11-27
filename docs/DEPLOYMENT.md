# 阿里云 Linux 部署

## 1. 配置

在服务器项目目录中执行：

```bash
cd /opt/qq-dota-agent
cp config/config.example.json config/config.json
chmod 600 config/config.json
```

填写 QQ、OpenDota 和可选的 LLM 字段。真实 `config/config.json` 已在 `.gitignore` 和 `.dockerignore` 中排除。

## 2. Mihomo 代理

OpenDota 请求支持 Mihomo 的 HTTP 代理，`openDota.proxyUrl` 示例：

```json
"proxyUrl": "http://127.0.0.1:7890"
```

如果直接使用 `npm start` 运行在宿主机，通常填写 Mihomo 的本地 HTTP 端口即可。如果使用 Docker，容器内的 `127.0.0.1` 指向容器自身；这时应使用 Mihomo 在 Docker 网关地址上的可访问地址，或让服务直接运行在宿主机。服务不会把代理地址写入日志。

如果代理需要认证，再填写 `proxyUsername` 和 `proxyPassword`。不要在命令行参数、提交记录或群聊中放置密码。

## 3. Docker 启动

```bash
docker compose up -d --build
docker compose logs -f --tail=200
```

Compose 已限制容器能力、日志大小和权限。数据目录为 `./data`，健康状态文件为 `data/health.json`。

## 4. 系统安全

- 阿里云安全组只开放受限来源的 SSH，不开放公网 HTTP 端口。
- SSH 使用密钥登录，应用使用普通用户运行。
- QQ 管理端设置服务器出口 IP 白名单。
- 开启 NTP/chrony 时间同步。
- `AppSecret`、OpenDota Key、LLM Key 和代理密码不进入镜像、Git 或日志。
- 每月检查依赖更新，核心凭证按平台建议定期轮换。

## 5. 验证

```bash
npm run check
OPENDOTA_PROXY_URL=http://127.0.0.1:7890 npm run smoke:opendota
cat data/health.json
```

QQ 凭据写入后，发送测试群命令：

```text
@机器人 帮助
@机器人 账号 70388657
@机器人 比赛 9102627872
```

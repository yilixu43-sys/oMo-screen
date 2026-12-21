# 服务器部署（omo-hnuer.com.cn / 106.52.77.123）

> 目标：给"订单/计费" API 一个稳定的公网地址，顺带给屏幕页面一个网页预览入口。
> 车机屏正式运行时**仍然用打进 APK 的那份页面**，不依赖这台服务器存活。

---

## 服务器信息（已确认）

| 项 | 值 |
|---|---|
| 公网 IP | `106.52.77.123` |
| 内网 IP | `10.1.0.3` |
| 系统 | Ubuntu Server 24.04 LTS 64bit |
| 配置 | 2 核 / 8 GB / 80 GB |
| 流量 | 800 GB / 月（够用，不要自建瓦片） |
| 到期 | 2027-12-08（自动续费**已关闭**，记得开） |
| 域名 | `omo-hnuer.com.cn`（广州云讯注册，DNS 在 DNSPod） |

---

## 第 0 步：先想清楚一件事 —— 备案

**大陆服务器 + 域名走 80/443，必须完成 ICP 备案，否则会被阻断。** 备案需要主体资质（学校或公司），学生团队自己办不了，周期通常 1–3 周。

所以分两个阶段，别互相等：

| 阶段 | 访问方式 | 用途 | 前置条件 |
|---|---|---|---|
| **A（今天就能用）** | `http://106.52.77.123:8080/api` | 后端联调、屏幕接数据 | 只开安全组端口 |
| **B（备案后）** | `https://omo-hnuer.com.cn/api` | 正式环境 | 域名实名 + 备案通过 |

**先按 A 做，B 等备案下来再切。** 代码里把 base URL 做成一个常量，切换只改一行。

另外两件必须做的事：

1. 域名要**实名认证**（域名控制台里那个 tab），不实名不解析
2. 服务器控制台里把**自动续费打开**，2027-12-08 到期，别到时候才发现

---

## 阶段 A：用 IP 跑起来（不依赖域名和备案）

### A1. 安全组 / 防火墙

腾讯云控制台 → 轻量应用服务器 → 防火墙，放行：

```
22    （SSH，建议限制来源 IP）
8080  （HTTP API + 网页预览）
```

**不要放行 5432 / 3306 / 6379**，数据库只允许本机连。

### A2. 登录并初始化

```bash
ssh ubuntu@106.52.77.123        # 或 root@，看镜像默认用户

# 上传本目录到服务器
scp -r deploy ubuntu@106.52.77.123:~/

sudo bash ~/deploy/bootstrap.sh
```

`bootstrap.sh` 会装 nginx、建目录、建 `omo` 账号、配 UFW。**不会**装 Node 和数据库——那是组员的事。

### A3. Node API 跑起来

组员把 API 放在 `/srv/omo/api`，入口 `server.js`，监听 `127.0.0.1:3000`。

```bash
# 环境变量（含数据库密码、屏幕令牌密钥），权限 600，不要进 git
sudo nano /etc/omo/api.env

sudo systemctl daemon-reload
sudo systemctl enable --now omo-api
sudo systemctl status omo-api
journalctl -u omo-api -f
```

### A4. 网页预览（可选但建议）

```bash
sudo mkdir -p /srv/omo/site
# 把打包进 APK 的那份页面同步过来，重命名成 index.html（避免中文文件名在 URL 里转义）
scp 车机屏原型.html ubuntu@106.52.77.123:/tmp/
ssh ubuntu@106.52.77.123 'sudo mv /tmp/车机屏原型.html /srv/omo/site/index.html'
scp -r assets ubuntu@106.52.77.123:/tmp/ && ssh ubuntu@106.52.77.123 'sudo cp -r /tmp/assets /srv/omo/site/'
```

访问 `http://106.52.77.123:8080/?demo=1` 就能在浏览器里看页面。

> 注意：**页面从 HTTP 服务加载时，才允许去请求车内的 HTTP 路径接口**。
> 如果以后换成 HTTPS，`path_url`（`http://192.168.1.101:8080/...`）会被当成混合内容拦掉。
> 这也是"页面继续打包进 APK"的理由之一 —— APK 里的页面不受这个限制。

### A5. 验证

```bash
curl -s http://106.52.77.123:8080/api/health
curl -s "http://106.52.77.123:8080/api/trip/current?vehicleId=OMO_0008"
```

---

## 阶段 B：域名 + HTTPS（备案通过后）

### B1. DNS 解析

DNSPod 里给 `omo-hnuer.com.cn` 加两条 A 记录：

| 主机记录 | 类型 | 记录值 | TTL |
|---|---|---|---|
| `@` | A | `106.52.77.123` | 600 |
| `www` | A | `106.52.77.123` | 600 |

验证：`dig +short omo-hnuer.com.cn` 应返回 `106.52.77.123`。

### B2. 证书

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d omo-hnuer.com.cn -d www.omo-hnuer.com.cn
```

certbot 会自动改 nginx 配置并加 90 天续期定时任务。验证续期：`sudo certbot renew --dry-run`。

### B3. 切到 443

`nginx/omo.conf` 里已经有注释好的 443 段，解开、把 `listen 8080` 改回 `80`，`nginx -t && systemctl reload nginx`。

### B4. 屏幕侧改一处

页面/APK 里的 API base 从 `http://106.52.77.123:8080/api` 换成 `https://omo-hnuer.com.cn/api`，重新打包。

---

## 文件说明

| 文件 | 作用 |
|---|---|
| `bootstrap.sh` | 服务器一次性初始化（nginx / 目录 / omo 账号 / UFW） |
| `nginx/omo.conf` | 站点配置：静态页面 + `/api` 反代，含 HTTPS 段（注释状态） |
| `systemd/omo-api.service` | API 的守护进程单元，挂了自动重启 |
| `add-member.sh` | 给组员开服务器账号（每人一个，按角色配 sudo） |
| `账号与权限.md` | **腾讯云子用户 + 服务器账号 + 还缺哪些设置** |

---

## 几条经验

- **API 和页面同源**（都在 `/` 下），前端就不用处理 CORS。跨域是联调期最大的时间黑洞。
- nginx 反代 `/api/` 时注意尾斜杠：`proxy_pass http://127.0.0.1:3000/;` 会把 `/api/trip` 变成 `/trip`，后端路由按这个写，或者两边都保持一致。
- 屏幕令牌放 `Authorization` 头，**不要放 URL 参数**（会进日志、会被截图）。
- 日志：`journalctl -u omo-api --since "1 hour ago"`，别自己写日志文件再忘了轮转。
- 备份：订单数据只有几 MB，`pg_dump` 每天一次存本地 + 一份到对象存储，脚本十分钟的事。

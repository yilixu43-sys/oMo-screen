#!/usr/bin/env bash
# 鸥眸服务器一次性初始化（Ubuntu 24.04）
# 用法：sudo bash bootstrap.sh
# 幂等：重复执行不会破坏已有配置。

set -euo pipefail

echo "==> 检查系统"
. /etc/os-release
if [ "${ID}" != "ubuntu" ]; then
  echo "脚本按 Ubuntu 写的，当前是 ${ID}，请手动调整" >&2
  exit 1
fi

APP_USER="omo"
API_DIR="/srv/omo/api"
SITE_DIR="/srv/omo/site"
ENV_FILE="/etc/omo/api.env"

echo "==> 安装基础软件"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nginx curl ca-certificates rsync ufw >/dev/null

echo "==> 创建运行账号 ${APP_USER}（无登录权限）"
if ! id "${APP_USER}" >/dev/null 2>&1; then
  useradd --system --create-home --shell /usr/sbin/nologin "${APP_USER}"
fi

echo "==> 创建目录"
install -d -o "${APP_USER}" -g "${APP_USER}" "${API_DIR}"
install -d -o "${APP_USER}" -g "${APP_USER}" "${SITE_DIR}"
install -d -o "${APP_USER}" -g "${APP_USER}" /var/log/omo

echo "==> 环境变量文件"
if [ ! -f "${ENV_FILE}" ]; then
  cat > "${ENV_FILE}" <<'EOF'
# 订单/计费 API 的运行时配置。改完 systemctl restart omo-api
NODE_ENV=production
PORT=3000
# 数据库只走本机，不要填公网地址
DATABASE_URL=postgres://omo:CHANGE_ME@127.0.0.1:5432/omo
# 屏幕设备令牌签名密钥，32 位以上随机串
SCREEN_TOKEN_SECRET=CHANGE_ME
EOF
  chmod 600 "${ENV_FILE}"
  chown root:root "${ENV_FILE}"
  echo "    已生成 ${ENV_FILE}，记得改 CHANGE_ME"
else
  echo "    已存在，跳过"
fi

echo "==> 防火墙（数据库端口不开放）"
# 只追加规则，不 reset：reset 会清掉既有的 SSH 放行，容易把自己关在门外
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp   >/dev/null
ufw allow 8080/tcp >/dev/null
ufw --force enable >/dev/null

echo "==> nginx"
# 先移除默认站点，避免 default_server 抢占
rm -f /etc/nginx/sites-enabled/default
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
install -m 644 "${SCRIPT_DIR}/nginx/omo.conf" /etc/nginx/sites-available/omo.conf
ln -sf /etc/nginx/sites-available/omo.conf /etc/nginx/sites-enabled/omo.conf
nginx -t
systemctl enable --now nginx
systemctl reload nginx

echo "==> systemd 单元"
install -m 644 "${SCRIPT_DIR}/systemd/omo-api.service" /etc/systemd/system/omo-api.service
systemctl daemon-reload
# API 还没部署时不要让它进入 failed 循环
if [ -f "${API_DIR}/server.js" ]; then
  systemctl enable --now omo-api
  echo "    已启动 omo-api"
else
  echo "    跳过启动：${API_DIR}/server.js 还不存在"
fi

echo
echo "==> 完成"
echo "    站点目录：${SITE_DIR}（放 index.html 与 assets/）"
echo "    API 目录：${API_DIR}"
echo "    环境变量：${ENV_FILE}"
echo "    自检：curl -s http://127.0.0.1:8080/api/health"

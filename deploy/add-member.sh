#!/usr/bin/env bash
# 给组员开一个服务器账号（每人一个，不共用 ubuntu/root）
#
# 用法：
#   sudo bash add-member.sh <用户名> "<SSH公钥>"        # 普通成员：可部署、可看日志、不能 sudo
#   sudo bash add-member.sh <用户名> "<SSH公钥>" sudo   # 核心成员：可 sudo（会记录到 auth.log）
#   sudo bash add-member.sh <用户名> --file ~/id.pub   # 从文件读公钥
#
# 例：
#   sudo bash add-member.sh zhangsan "ssh-ed25519 AAAAC3Nza... zhangsan@laptop"
#
# 重复执行是安全的：已存在的用户只更新公钥和组。

set -euo pipefail

USER_NAME="${1:-}"
KEY_ARG="${2:-}"
ROLE="${3:-deploy}"

if [ -z "${USER_NAME}" ] || [ -z "${KEY_ARG}" ]; then
  sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 1
fi

if [ "${KEY_ARG}" = "--file" ]; then
  KEY_FILE="${3:-}"
  if [ -z "${KEY_FILE}" ] || [ ! -f "${KEY_FILE}" ]; then
    echo "第三个参数应该是公钥文件路径" >&2; exit 1
  fi
  KEY_ARG="$(cat "${KEY_FILE}")"
  ROLE="deploy"
fi

case "${KEY_ARG}" in
  ssh-*|ecdsa-*) : ;;
  *) echo "第二个参数看起来不是 SSH 公钥（应以 ssh-ed25519 / ssh-rsa 开头）" >&2; exit 1 ;;
esac

# ---------- 组 ----------
getent group omo-dev >/dev/null || groupadd omo-dev     # 能读写 /srv/omo
getent group omo-sudo >/dev/null || groupadd omo-sudo   # 能 sudo

# ---------- 用户 ----------
if ! id "${USER_NAME}" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash --groups omo-dev "${USER_NAME}"
  echo "已创建用户 ${USER_NAME}"
else
  echo "用户 ${USER_NAME} 已存在，更新配置"
  usermod -aG omo-dev "${USER_NAME}"
fi

# ---------- 公钥 ----------
HOME_DIR="$(getent passwd "${USER_NAME}" | cut -d: -f6)"
install -d -m 700 -o "${USER_NAME}" -g "${USER_NAME}" "${HOME_DIR}/.ssh"
touch "${HOME_DIR}/.ssh/authorized_keys"
# 同一把钥匙不重复写入
grep -qF "${KEY_ARG}" "${HOME_DIR}/.ssh/authorized_keys" || echo "${KEY_ARG}" >> "${HOME_DIR}/.ssh/authorized_keys"
chmod 600 "${HOME_DIR}/.ssh/authorized_keys"
chown "${USER_NAME}:${USER_NAME}" "${HOME_DIR}/.ssh/authorized_keys"

# ---------- 目录权限 ----------
# setgid：组员新建的文件自动归 omo-dev 组，互相能改
install -d -g omo-dev -m 2775 /srv/omo/api
install -d -g omo-dev -m 2775 /srv/omo/site
usermod -aG omo-dev omo 2>/dev/null || true

# ---------- sudo ----------
if [ "${ROLE}" = "sudo" ]; then
  usermod -aG omo-sudo "${USER_NAME}"
  cat > "/etc/sudoers.d/90-omo-${USER_NAME}" <<EOF
# ${USER_NAME} 属于核心成员，给完整 sudo（操作会记入 /var/log/auth.log）
%omo-sudo ALL=(ALL) ALL
EOF
  chmod 440 "/etc/sudoers.d/90-omo-${USER_NAME}"
  visudo -cf "/etc/sudoers.d/90-omo-${USER_NAME}" >/dev/null
  echo "已授予 sudo"
else
  # 普通成员只放开日常部署用得到的几条，不要给全量 sudo
  cat > "/etc/sudoers.d/90-omo-${USER_NAME}" <<EOF
${USER_NAME} ALL=(root) NOPASSWD: /usr/bin/systemctl restart omo-api, \\
    /usr/bin/systemctl status omo-api, \\
    /usr/bin/systemctl reload nginx, \\
    /usr/bin/systemctl status nginx, \\
    /usr/sbin/nginx -t, \\
    /usr/bin/journalctl -u omo-api *
EOF
  chmod 440 "/etc/sudoers.d/90-omo-${USER_NAME}"
  visudo -cf "/etc/sudoers.d/90-omo-${USER_NAME}" >/dev/null
  echo "已授予受限 sudo（只能重启服务、看日志、校验 nginx）"
fi

echo
echo "完成。让组员这样登录："
echo "    ssh ${USER_NAME}@106.52.77.123"
echo
echo "要收回权限："
echo "    sudo userdel -r ${USER_NAME}; sudo rm -f /etc/sudoers.d/90-omo-${USER_NAME}"

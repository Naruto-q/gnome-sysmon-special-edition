#!/usr/bin/env bash
# ============================================================
# sysmon@local —— 悬浮窗（含天气）一键安装 / 恢复脚本
#
#   安装/恢复：bash install.sh
#   查看状态：bash install.sh --status
#   卸载：    bash install.sh --uninstall
#
# 纯用户级，不需要 sudo。装完需注销重登一次（GNOME 只在会话
# 启动时扫描扩展目录，且 ESM 模块缓存导致 disable/enable 不重载）。
# ============================================================
set -euo pipefail

UUID="sysmon@local"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 源目录：本目录下的 sysmon@local（目录名与扩展 UUID 一致）
SRC="$HERE/sysmon@local"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

die() { echo "错误：$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "缺少命令 $1"; }

_enabled_list() {
    gsettings get org.gnome.shell enabled-extensions 2>/dev/null || echo "[]"
}

add_enabled() {
    python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
cur = subprocess.run(["gsettings","get","org.gnome.shell","enabled-extensions"],
                     capture_output=True, text=True, check=True).stdout.strip()
try:
    lst = ast.literal_eval(cur)
except Exception:
    lst = []
if uuid not in lst:
    lst.append(uuid)
    subprocess.run(["gsettings","set","org.gnome.shell","enabled-extensions",str(lst)], check=True)
    print("  ✓ 已加入启用列表")
else:
    print("  · 已在启用列表中")
PY
}

remove_enabled() {
    python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
cur = subprocess.run(["gsettings","get","org.gnome.shell","enabled-extensions"],
                     capture_output=True, text=True, check=True).stdout.strip()
try:
    lst = ast.literal_eval(cur)
except Exception:
    lst = []
if uuid in lst:
    lst = [x for x in lst if x != uuid]
    subprocess.run(["gsettings","set","org.gnome.shell","enabled-extensions",str(lst)], check=True)
    print("  ✓ 已从启用列表移除")
else:
    print("  · 原本就不在启用列表")
PY
}

do_install() {
    need gsettings; need glib-compile-schemas
    [ -d "$SRC" ] || die "找不到扩展源目录：$SRC（本脚本需与 sysmon@local/ 放在同一目录）"
    echo "==> 安装 $UUID 到 $DEST"
    mkdir -p "$(dirname "$DEST")"
    rm -rf "$DEST"
    # 用 cp -r 而非 cp -a：某些沙箱 / 挂载点不允许保留时间戳，
    # cp -a 会逐个文件报「不允许的操作」并让 set -e 提前退出
    cp -r "$SRC" "$DEST"
    if [ -d "$DEST/schemas" ]; then
        glib-compile-schemas "$DEST/schemas" && echo "  ✓ schema 已编译"
    fi
    echo "==> 启用扩展"
    add_enabled
    echo
    echo "完成。请注销重新登录一次（GNOME 只在此时扫描扩展目录）。"
    echo
    echo "本版本含：可拖拽悬浮窗（CPU/内存/网速）+ 本地天气温度 + 设置 GUI"
    echo "设置入口：扩展管理器里点「System Monitor」的齿轮，或命令行："
    echo "  gnome-extensions prefs $UUID"
    echo
    echo "天气可配置项（在 GUI 里改，即时生效）："
    echo "  - 城市名（英文）/ 经纬度"
    echo "  - 天气刷新间隔（分钟，默认 60）"
    echo "  - 网速刷新间隔（毫秒，默认 2500）"
    echo "  - 显示天气开关 + 立即刷新按钮"
}

do_status() {
    echo "==> 状态检查"
    if [ -d "$DEST" ]; then
        echo "  文件：已安装  ($DEST)"
    else
        echo "  文件：未安装"
    fi
    if _enabled_list | grep -q "$UUID"; then
        echo "  启用列表：已启用"
    else
        echo "  启用列表：未启用"
    fi
    if command -v gnome-extensions >/dev/null 2>&1; then
        if gnome-extensions list 2>/dev/null | grep -qx "$UUID"; then
            echo "  运行时：shell 已识别"
        else
            echo "  运行时：shell 尚未识别（需要注销重登）"
        fi
    fi
}

do_uninstall() {
    echo "==> 卸载 $UUID"
    remove_enabled
    rm -rf "$DEST"
    echo "  ✓ 文件已删除"
    echo "注销重登后组件消失。"
}

case "${1:-install}" in
    --status|-s) do_status ;;
    --uninstall|-u) do_uninstall ;;
    -h|--help)
        cat <<'USAGE'
用法: bash install.sh [选项]

  （无参数）      安装/恢复扩展并加入启用列表
  --status, -s    查看安装、启用状态
  --uninstall, -u 卸载扩展
  --help, -h      显示本帮助

说明: 纯用户级，不需要 sudo；装完需注销重登一次。
USAGE
        ;;
    install|"") do_install ;;
    *) die "未知参数：$1（用 --help 查看）" ;;
esac

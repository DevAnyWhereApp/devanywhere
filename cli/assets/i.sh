#!/usr/bin/env bash
# DevAnyWhere 一条命令安装（macOS / Linux）——全程用户态，无需管理员密码。
# 用法：bash <(curl -fsSL https://devanywhere.cn/i.sh)
# 流程：探测平台 → 下载钉版运行环境（sha256 校验）→ 安装 DevAnyWhere → 写自包含启动壳 → 进入登录。
# 钉值与 cli/assets/runtime-manifest.json 同源（测试对拍防漂移）。

set -euo pipefail

NODE_VER="24.22.1"
MIRROR="https://registry.npmmirror.com/-/binary/node/v${NODE_VER}/"
MIRROR_FALLBACK="https://nodejs.org/dist/v${NODE_VER}/"
# CLI 安装包通道：环境变量 DEVANYWHERE_CLI_TGZ_URL 可覆盖（发布环境注入）；占位缺省不指向任何真实通道
CLI_TGZ="${DEVANYWHERE_CLI_TGZ_URL:-https://cli-tgz.example.invalid/devanywhere-latest.tgz}"

DVA_HOME="$HOME/.devanywhere"
RT_ROOT="$DVA_HOME/runtime"
TMP_DIR="$DVA_HOME/.tmp-install"

echo ""
echo "正在为你准备 DevAnyWhere（约 1 分钟，无需管理员密码）…"

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS-$ARCH" in
  Darwin-arm64)  PKEY="darwin-arm64"; FILE="node-v${NODE_VER}-darwin-arm64.tar.gz";  SHA="89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7" ;;
  Darwin-x86_64) PKEY="darwin-x64";   FILE="node-v${NODE_VER}-darwin-x64.tar.gz";   SHA="d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035" ;;
  Linux-x86_64)  PKEY="linux-x64";    FILE="node-v${NODE_VER}-linux-x64.tar.xz";    SHA="6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6" ;;
  Linux-aarch64|Linux-arm64) PKEY="linux-arm64"; FILE="node-v${NODE_VER}-linux-arm64.tar.xz"; SHA="dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e" ;;
  *)
    echo "这台电脑的系统（$OS $ARCH）暂时不在支持列表里——目前支持 Apple 芯片/Intel 的 Mac 与常见 Linux。"
    echo "如果你认为这里不该出现这个提示，请在手机 App 里「告诉我们」。"
    exit 1
    ;;
esac

RT="$RT_ROOT/node-v${NODE_VER}-${PKEY}"

if [ ! -x "$RT/bin/node" ]; then
  mkdir -p "$RT_ROOT" "$TMP_DIR"
  PKG="$TMP_DIR/$FILE"
  echo "下载运行环境…"
  if ! curl -fSL --retry 2 --connect-timeout 15 -o "$PKG" "${MIRROR}${FILE}"; then
    echo "主镜像暂时不可达，换备用源…"
    curl -fSL --retry 2 --connect-timeout 15 -o "$PKG" "${MIRROR_FALLBACK}${FILE}"
  fi
  echo "校验完整性…"
  if command -v shasum >/dev/null 2>&1; then
    echo "$SHA  $PKG" | shasum -a 256 -c - >/dev/null || { echo "下载内容校验不符（可能被篡改），已中止——请重试；反复出现请在手机 App 里「告诉我们」。"; rm -rf "$TMP_DIR"; exit 1; }
  else
    echo "$SHA  $PKG" | sha256sum -c - >/dev/null || { echo "下载内容校验不符（可能被篡改），已中止——请重试；反复出现请在手机 App 里「告诉我们」。"; rm -rf "$TMP_DIR"; exit 1; }
  fi
  tar -xf "$PKG" -C "$RT_ROOT"
  rm -rf "$TMP_DIR"
  echo "✓ 运行环境就绪"
else
  echo "✓ 运行环境就绪（已有，跳过下载）"
fi

export PATH="$RT/bin:$PATH"
mkdir -p "$DVA_HOME/bin"

echo "安装 DevAnyWhere…"
# 直指运行环境内的 npm 真身（npm-cli.js 绝对路径 + 钉版前缀）——不经 shim，干净机器无 env node 也可跑
"$RT/bin/node" "$RT/lib/node_modules/npm/bin/npm-cli.js" install -g --prefix="$RT" "$CLI_TGZ"
echo "✓ DevAnyWhere 已安装"

# 自包含启动壳（直指钉版运行环境的 node 与包入口）：干净机器（PATH 无 node）上的命令从此可跑。
# 写前 rm -f——旧装机的同名软链指向 shim 本体，直接写会顺链误伤。
write_launcher() {  # $1=命令名 $2=包入口绝对路径
  rm -f "$DVA_HOME/bin/$1"
  {
    echo '#!/bin/sh'
    echo '# DevAnyWhere 启动壳（装机自动生成，请勿手改）——直指钉版运行环境，可运行性不依赖 PATH'
    echo "exec \"$RT/bin/node\" \"$2\" \"\$@\""
  } > "$DVA_HOME/bin/$1"
  chmod 755 "$DVA_HOME/bin/$1"
}
write_launcher devanywhere "$RT/lib/node_modules/@devanywhere/cli/bin/devanywhere.js"
if [ ! -x "$DVA_HOME/bin/devanywhere" ]; then
  echo "启动壳未能就位——请重试；反复出现请在手机 App 里「告诉我们」。"
  exit 1
fi

# 登录即接入（安装后自动进入登录；经刚写好的启动壳调用——同伴两壳由 install 幂等写入并就位校验）
"$DVA_HOME/bin/devanywhere" install

echo ""
# PATH 持久化（用户态 rc 文件，幂等——重复安装不重复追加）：让新终端直接能用 devanywhere
RC_LINE='export PATH="$HOME/.devanywhere/bin:$PATH"  # DevAnyWhere'
for RC in "$HOME/.zshrc" "$HOME/.bashrc"; do
  if [ -f "$RC" ] || [ "$RC" = "$HOME/.zshrc" ]; then
    touch "$RC"
    grep -qF 'DevAnyWhere' "$RC" 2>/dev/null || echo "$RC_LINE" >> "$RC"
  fi
done

echo "以后想用：在终端输入 devanywhere 回车（本次已自动写入终端配置；如提示找不到命令，用 $DVA_HOME/bin/devanywhere）。"

#!/usr/bin/env bash
set -euo pipefail

# Hato 安装脚本（Bun 运行时，支持 curl 一键安装与临时中国镜像源）

CN_MIRROR="${HATO_CN_MIRROR:-0}"
TARGET_DIR=""
VERSION="${HATO_VERSION:-}"
RELEASE_BASE_URL="${HATO_RELEASE_BASE_URL:-}"
SKIP_SETUP=0
ALLOW_UNVERIFIED_MIRROR=0
WITH_PLAYWRIGHT=0
INSTALL_BIN=1

REPO_SLUG="peach0x33a/hato"
DEFAULT_INSTALL_DIR="${HOME}/.local/share/hato"

SCRIPT_PATH="${BASH_SOURCE[0]:-}"
SOURCE_ROOT=""
if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
  SOURCE_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
fi

usage() {
  cat <<'EOF'
用法:
  bash scripts/install.sh [选项]
  curl -fsSL https://raw.githubusercontent.com/peach0x33a/hato/main/scripts/install.sh | bash -s -- [选项]

选项:
  --cn, --mirror            临时使用中国镜像源 (npmmirror) 安装依赖，不修改全局配置
  --dir <path>              指定安装目标目录（curl 安装默认 ~/.local/share/hato）
  --version <tag>           指定要下载的发行版标签（如 v0.1.0 或 nightly，默认获取 latest）
  --nightly                 安装最新的 nightly 预览版（等效于 --version nightly）
  --release-url <base_url>  自定义发行版下载基础 URL（可用于镜像加速）
  --allow-unverified-mirror 允许自定义镜像缺少校验清单（须同时指定 --release-url）
  --with-playwright         同时安装 Playwright Chromium 浏览器内核
  --skip-setup              跳过安装后的交互式配置向导 (setup)
  --no-bin                  不在 ~/.local/bin/hato 创建快捷启动脚本
  -h, --help                显示此帮助信息

环境变量:
  HATO_CN_MIRROR=1          等效于 --cn
  HATO_VERSION=<tag>        等效于 --version
  HATO_RELEASE_BASE_URL     等效于 --release-url
  HATO_HOME=<path>          自定义配置与数据目录（默认 ~/.hato）
EOF
}

log_info()  { printf '\033[1;34m[Hato]\033[0m %s\n' "$*"; }
log_ok()    { printf '\033[1;32m[Hato]\033[0m %s\n' "$*"; }
log_warn()  { printf '\033[1;33m[Hato]\033[0m %s\n' "$*"; }
log_err()   { printf '\033[1;31m[Hato]\033[0m %s\n' "$*" >&2; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cn|--mirror)
      CN_MIRROR=1
      shift
      ;;
    --dir)
      if [[ $# -lt 2 ]]; then
        log_err "--dir 需要指定目标路径"
        exit 1
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    --version)
      if [[ $# -lt 2 ]]; then
        log_err "--version 需要指定版本号"
        exit 1
      fi
      VERSION="$2"
      shift 2
      ;;
    --nightly)
      VERSION="nightly"
      shift
      ;;
    --release-url)
      if [[ $# -lt 2 ]]; then
        log_err "--release-url 需要指定基础 URL"
        exit 1
      fi
      RELEASE_BASE_URL="$2"
      shift 2
      ;;
    --allow-unverified-mirror)
      ALLOW_UNVERIFIED_MIRROR=1
      shift
      ;;
    --with-playwright)
      WITH_PLAYWRIGHT=1
      shift
      ;;
    --skip-setup)
      SKIP_SETUP=1
      shift
      ;;
    --no-bin)
      INSTALL_BIN=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_err "未知参数: $1"
      usage
      exit 1
      ;;
  esac
done

if [[ "$ALLOW_UNVERIFIED_MIRROR" == "1" && -z "$RELEASE_BASE_URL" ]]; then
  log_err "--allow-unverified-mirror 需要自定义发行版下载地址"
  exit 1
fi

# 1. 检查 Bun 运行时
if ! command -v bun >/dev/null 2>&1; then
  log_err "未检测到 bun，请先安装 Bun（https://bun.sh）: curl -fsSL https://bun.sh/install | bash"
  exit 1
fi

BUN_VERSION="$(bun --version)"
log_info "检测到 Bun v${BUN_VERSION}"

# 2. 配置临时中国镜像源（仅作用于当前脚本子进程，不写入全局配置文件）
if [[ "$CN_MIRROR" == "1" ]]; then
  export npm_config_registry="https://registry.npmmirror.com"
  export BUN_CONFIG_REGISTRY="https://registry.npmmirror.com"
  export PLAYWRIGHT_DOWNLOAD_HOST="https://npmmirror.com/mirrors/playwright"
  log_info "已临时启用中国镜像源 (npmmirror)，本次安装结束后自动失效"
fi

# 3. 判断是本地仓库/发行包执行，还是远程 curl 一键安装
TMP_DOWNLOAD_DIR=""
cleanup() {
  if [[ -n "$TMP_DOWNLOAD_DIR" && -d "$TMP_DOWNLOAD_DIR" ]]; then
    rm -rf "$TMP_DOWNLOAD_DIR"
  fi
}
trap cleanup EXIT

HAS_LOCAL_SOURCE=0
if [[ -n "$SOURCE_ROOT" && -f "${SOURCE_ROOT}/package.json" ]]; then
  HAS_LOCAL_SOURCE=1
fi

if [[ "$HAS_LOCAL_SOURCE" == "0" ]]; then
  if ! command -v curl >/dev/null 2>&1; then
    log_err "远程安装需要 curl，请先安装 curl"
    exit 1
  fi
  if ! command -v tar >/dev/null 2>&1; then
    log_err "远程安装需要 tar，请先安装 tar"
    exit 1
  fi

  if [[ -z "$VERSION" ]]; then
    log_info "正在查询最新发行版本..."
    if ! VERSION="$(curl -fsSL "https://api.github.com/repos/${REPO_SLUG}/releases/latest" | bun -e '
      const data = JSON.parse(await Bun.stdin.text());
      if (typeof data.tag_name !== "string" || !data.tag_name.trim()) process.exit(1);
      process.stdout.write(data.tag_name);
    ')"; then
      log_err "无法获取最新版本。请重试或使用 --version 指定发行版。"
      exit 1
    fi
  fi
  if [[ "$VERSION" =~ ^[0-9] ]]; then
    TAG="v${VERSION}"
  else
    TAG="$VERSION"
  fi
  ARCHIVE_NAME="hato-${TAG}.tar.gz"
  BASE_URL="${RELEASE_BASE_URL:-https://github.com/${REPO_SLUG}/releases/download/${TAG}}"
  DOWNLOAD_URL="${BASE_URL%/}/${ARCHIVE_NAME}"

  TMP_DOWNLOAD_DIR="$(mktemp -d)"
  log_info "正在下载发行包: ${DOWNLOAD_URL}"
  curl -fL --progress-bar "$DOWNLOAD_URL" -o "${TMP_DOWNLOAD_DIR}/${ARCHIVE_NAME}"

  CHECKSUM_URL="${BASE_URL%/}/SHA256SUMS"
  if curl -fsSL "$CHECKSUM_URL" -o "${TMP_DOWNLOAD_DIR}/SHA256SUMS" 2>/dev/null; then
    EXPECTED_SHA="$(awk -v name="$ARCHIVE_NAME" '$2 == name || $2 == "*" name { print $1; exit }' "${TMP_DOWNLOAD_DIR}/SHA256SUMS")"
    if [[ ! "$EXPECTED_SHA" =~ ^[[:xdigit:]]{64}$ ]]; then
      log_err "SHA256SUMS 缺少 ${ARCHIVE_NAME} 的有效校验值"
      exit 1
    fi
    if command -v shasum >/dev/null 2>&1; then
      ACTUAL_SHA="$(shasum -a 256 "${TMP_DOWNLOAD_DIR}/${ARCHIVE_NAME}" | awk '{print $1}')"
    elif command -v sha256sum >/dev/null 2>&1; then
      ACTUAL_SHA="$(sha256sum "${TMP_DOWNLOAD_DIR}/${ARCHIVE_NAME}" | awk '{print $1}')"
    elif command -v openssl >/dev/null 2>&1; then
      ACTUAL_SHA="$(openssl dgst -sha256 "${TMP_DOWNLOAD_DIR}/${ARCHIVE_NAME}" | awk '{print $NF}')"
    else
      log_err "校验发行包需要 shasum、sha256sum 或 openssl"
      exit 1
    fi
    if [[ "$ACTUAL_SHA" != "$(printf '%s' "$EXPECTED_SHA" | tr A-F a-f)" ]]; then
      log_err "发行包 SHA256 校验失败"
      exit 1
    fi
    log_ok "SHA256 校验通过 (${ACTUAL_SHA:0:12}...)"
  elif [[ "$ALLOW_UNVERIFIED_MIRROR" == "1" ]]; then
    log_warn "已显式允许从缺少 SHA256SUMS 的镜像安装"
  else
    log_err "无法读取发行包的 SHA256SUMS"
    exit 1
  fi

  tar -xzf "${TMP_DOWNLOAD_DIR}/${ARCHIVE_NAME}" -C "$TMP_DOWNLOAD_DIR"

  SOURCE_ROOT="${TMP_DOWNLOAD_DIR}/hato-${TAG}"
  if [[ ! -f "${SOURCE_ROOT}/package.json" ]]; then
    log_err "解压后的发行包缺少 package.json: ${SOURCE_ROOT}"
    exit 1
  fi

  if [[ -z "$TARGET_DIR" ]]; then
    TARGET_DIR="$DEFAULT_INSTALL_DIR"
  fi
fi

# 4. 确定安装目录并同步文件
INSTALL_DIR="$SOURCE_ROOT"
if [[ -n "$TARGET_DIR" ]]; then
  mkdir -p "$TARGET_DIR"
  TARGET_ABS="$(cd "$TARGET_DIR" && pwd)"
  if [[ "$TARGET_ABS" != "$SOURCE_ROOT" ]]; then
    log_info "正在同步文件至目标目录: ${TARGET_ABS}"
    if command -v rsync >/dev/null 2>&1; then
      rsync -a --delete \
        --exclude 'node_modules' \
        --exclude 'web/node_modules' \
        --exclude '.git' \
        --exclude 'data' \
        --exclude 'release' \
        --exclude '.env' \
        --exclude 'config/hato.toml' \
        --exclude 'config/models.toml' \
        --exclude 'config/mcp.toml' \
        --exclude 'prompts' \
        "${SOURCE_ROOT}/" "${TARGET_ABS}/"
    else
      tar -C "${SOURCE_ROOT}" \
        --exclude='node_modules' \
        --exclude='web/node_modules' \
        --exclude='.git' \
        --exclude='data' \
        --exclude='release' \
        --exclude='.env' \
        --exclude='config/hato.toml' \
        --exclude='config/models.toml' \
        --exclude='config/mcp.toml' \
        --exclude='prompts' \
        -cf - . | tar -C "${TARGET_ABS}" -xf -
    fi
    calc_sha256() {
      if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
      elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
      else
        openssl dgst -sha256 "$1" | awk '{print $NF}'
      fi
    }

    is_known_release_template_sha() {
      local tpl="$1"
      local sha="$2"
      case "${tpl}:${sha}" in
        system.md:2c3d5285e7c0025e5045b3be4010fdac9056fe7da876bedf5d1de8dc31ce6b19) return 0 ;;
        router.md:41ca4093d1f7a623d30480400290e98eb6188b093e6cabd1342a943ed4ede543) return 0 ;;
        curator.md:fa3e9e19a9f42592fac3f16002d23e99ad09eb5197a607af42bb3f89d1365e30) return 0 ;;
        *) return 1 ;;
      esac
    }

    mkdir -p "${TARGET_ABS}/prompts/blocks"
    CHECKSUM_FILE="${TARGET_ABS}/prompts/.template-sha256"
    touch "$CHECKSUM_FILE"
    TMP_CHECKSUM_FILE="${CHECKSUM_FILE}.tmp.$$"
    : > "$TMP_CHECKSUM_FILE"

    for tpl in system.md router.md curator.md; do
      SRC_TPL="${SOURCE_ROOT}/prompts/${tpl}"
      DST_TPL="${TARGET_ABS}/prompts/${tpl}"
      if [[ ! -f "$SRC_TPL" ]]; then
        continue
      fi
      SRC_SHA="$(calc_sha256 "$SRC_TPL")"
      PREV_SHA="$(awk -v name="$tpl" '$2 == name { print $1; exit }' "$CHECKSUM_FILE" || true)"

      if [[ ! -f "$DST_TPL" ]]; then
        cp "$SRC_TPL" "$DST_TPL"
        printf '%s %s\n' "$SRC_SHA" "$tpl" >> "$TMP_CHECKSUM_FILE"
      else
        DST_SHA="$(calc_sha256 "$DST_TPL")"
        if [[ -n "$PREV_SHA" && "$DST_SHA" == "$PREV_SHA" ]]; then
          cp -f "$SRC_TPL" "$DST_TPL"
          printf '%s %s\n' "$SRC_SHA" "$tpl" >> "$TMP_CHECKSUM_FILE"
        elif [[ -z "$PREV_SHA" ]] && is_known_release_template_sha "$tpl" "$DST_SHA"; then
          cp -f "$SRC_TPL" "$DST_TPL"
          printf '%s %s\n' "$SRC_SHA" "$tpl" >> "$TMP_CHECKSUM_FILE"
        elif [[ "$DST_SHA" == "$SRC_SHA" ]]; then
          printf '%s %s\n' "$SRC_SHA" "$tpl" >> "$TMP_CHECKSUM_FILE"
        else
          log_warn "保留用户已修改的提示词模板: prompts/${tpl}"
          if [[ -n "$PREV_SHA" ]]; then
            printf '%s %s\n' "$PREV_SHA" "$tpl" >> "$TMP_CHECKSUM_FILE"
          fi
        fi
      fi
    done
    mv -f "$TMP_CHECKSUM_FILE" "$CHECKSUM_FILE"

    if [[ ! -f "${TARGET_ABS}/prompts/soul.md" && -f "${SOURCE_ROOT}/prompts/soul.md" ]]; then
      cp "${SOURCE_ROOT}/prompts/soul.md" "${TARGET_ABS}/prompts/soul.md"
    fi
  fi
  INSTALL_DIR="$TARGET_ABS"
fi

if [[ "${HATO_INSTALL_SYNC_ONLY:-0}" == "1" ]]; then
  exit 0
fi

cd "$INSTALL_DIR"

# 5. 安装依赖（区分预编译发行包模式与源码构建模式）
IS_RELEASE_BUNDLE=0
if [[ -f "${INSTALL_DIR}/web/dist/index.html" && ! -d "${INSTALL_DIR}/web/src" ]]; then
  IS_RELEASE_BUNDLE=1
fi

if [[ "$IS_RELEASE_BUNDLE" == "1" ]]; then
  log_info "检测到发行包，正在安装生产依赖..."
  if [[ -f "${INSTALL_DIR}/bun.lock" ]]; then
    bun install --frozen-lockfile --production
  else
    bun install --production
  fi
else
  log_info "检测到源码目录，正在安装依赖并构建 Web Console..."
  if [[ -f "${INSTALL_DIR}/bun.lock" ]]; then
    bun install --frozen-lockfile
  else
    bun install
  fi
  if [[ -f "${INSTALL_DIR}/web/package.json" ]]; then
    bun install --cwd "${INSTALL_DIR}/web"
    bun run build:web
  fi
fi

if [[ "$WITH_PLAYWRIGHT" == "1" ]]; then
  log_info "正在安装 Playwright Chromium 内核..."
  bunx playwright install chromium
fi

# 6. 初始化 ~/.hato 配置目录（不覆盖已有配置）
HATO_HOME_DIR="${HATO_HOME:-${HOME}/.hato}"
if [[ "$HATO_HOME_DIR" == ~* ]]; then
  HATO_HOME_DIR="${HOME}${HATO_HOME_DIR#\~}"
fi
mkdir -p "$HATO_HOME_DIR"

if [[ ! -f "${HATO_HOME_DIR}/.env" && -f "${INSTALL_DIR}/.env.example" ]]; then
  cp "${INSTALL_DIR}/.env.example" "${HATO_HOME_DIR}/.env"
  chmod 600 "${HATO_HOME_DIR}/.env"
  log_info "已初始化凭据模板 (chmod 600): ${HATO_HOME_DIR}/.env"
fi

if [[ ! -f "${HATO_HOME_DIR}/mcp.toml" && -f "${INSTALL_DIR}/config/mcp.example.toml" ]]; then
  cp "${INSTALL_DIR}/config/mcp.example.toml" "${HATO_HOME_DIR}/mcp.toml"
  log_info "已初始化 MCP 模板: ${HATO_HOME_DIR}/mcp.toml"
fi

# 7. 创建全局快捷命令 ~/.local/bin/hato
if [[ -f "${INSTALL_DIR}/src/cli/hato.ts" ]]; then
  chmod +x "${INSTALL_DIR}/src/cli/hato.ts"
fi

if [[ "$INSTALL_BIN" == "1" ]]; then
  BIN_DIR="${HOME}/.local/bin"
  if mkdir -p "$BIN_DIR" 2>/dev/null; then
    BIN_PATH="${BIN_DIR}/hato"
    cat > "$BIN_PATH" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec bun "${INSTALL_DIR}/src/cli/hato.ts" "\$@"
EOF
    chmod +x "$BIN_PATH"
    log_ok "已创建快捷命令: ${BIN_PATH}（请确保 ${BIN_DIR} 已加入 PATH）"
  fi
fi

log_ok "Hato 安装完成！"

# 8. 引导运行交互式配置向导
if [[ "$SKIP_SETUP" == "0" ]]; then
  if [[ -t 1 && ( -t 0 || -r /dev/tty ) ]]; then
    log_info "即将启动交互式配置向导 (hato setup)..."
    bun "${INSTALL_DIR}/src/cli/hato.ts" setup </dev/tty
  else
    log_info "当前为非交互终端，请稍后手动执行: bun \"${INSTALL_DIR}/src/cli/hato.ts\" setup"
  fi
else
  log_info "已跳过配置向导。启动前请先运行: bun \"${INSTALL_DIR}/src/cli/hato.ts\" setup"
fi

#!/usr/bin/env bash
# AGINT 插件准入校验（lint 模式，不阻断只警告）
# 规范：docs/plugins/PLUGIN-SPEC.md
# 用法：bin/plugin-check.sh <plugin-dir> [<plugin-dir> ...]
#       bin/plugin-check.sh --all     # 扫所有 ~/.dsh/profiles/web/plugins/agint-*

set -uo pipefail

# 仓库根：check_one 判「该目录是否需要 manifest」要读 cordis.patch.yml 的声明集合，
# 而 check_one 在脚本很早就被调用 ⇒ 必须在顶部解析一次（2026-12-13）。
repo_root="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)"

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
# 本机「AGINT 装在哪个 profile」的真源：install.sh 3.7 写的安装事实文件。
# ⚠️ 2026-10-21 修：此前写死 `$HOME/.dsh/profiles/web/plugins`。两个错：
#   ① 本机 DSH_HOME 是 `D:\DSH\AGINT-date`（不是 `~/.dsh`）；
#   ② web profile 已于 2026-10-18 退役（老板令），2026-10-20 确认目录已删。
#   写错的后果**很隐蔽**：目录不存在 ⇒ 落到仓内兜底（扫仓库 plugins/）⇒ 门禁
#   检的是仓库副本而不是宿主运行副本，**照样报绿**（查错了对象 = 假绿）。
DSH_PROFILE_NAME="$(sed -n 's/.*"profile"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DSH_HOME/.agint-bundle/profile.json" 2>/dev/null | head -1)"
[ -n "$DSH_PROFILE_NAME" ] || DSH_PROFILE_NAME="desktop"
PLUGINS_ROOT="${DSH_PLUGINS_ROOT:-$DSH_HOME/profiles/$DSH_PROFILE_NAME/plugins}"
# 仓内兜底：如果运行时副本不存在，从 bin/.. 找 plugins/（CI / 本地 lint 友好）
if [ ! -d "$PLUGINS_ROOT" ]; then
  _repo_root="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)"
  if [ -d "$_repo_root/plugins" ]; then
    PLUGINS_ROOT="$_repo_root/plugins"
  fi
fi
SPEC_URL="docs/plugins/PLUGIN-SPEC.md"

# 颜色（终端支持时）
if [ -t 1 ]; then RED=$'\033[31m'; YEL=$'\033[33m'; GRN=$'\033[32m'; RST=$'\033[0m'
else RED=''; YEL=''; GRN=''; RST=''
fi

log_warn() { printf '%s[WARN]%s %s\n' "$YEL" "$RST" "$*"; }
log_err()  { printf '%s[FAIL]%s %s\n' "$RED" "$RST" "$*"; }
log_ok()   { printf '%s[ OK]%s %s\n' "$GRN" "$RST" "$*"; }

# 检查单个插件目录
# ── JSON 取值（用 node，不用 jq）─────────────────────────────────────────────
# 为什么换掉 jq（2026-10-09）：jq **不是宿主保证的依赖**，本机就没装。缺 jq 时
# 下面整块 manifest 深度校验被 `elif` 跳过，tests.entry 也退化成固定兜底值
# test/smoke.mjs —— 也就是 33 个插件的 manifest 准入（维度 1/2/3/4/6）一直
# 在**空转**，却仍然打印出一堆 [OK]，比没有门禁更危险（check-soundness §一）。
# node 是 dsh 自身的运行依赖，一定存在。
mget() { # $1=json 文件 $2=JS 表达式（变量 m 已注入）；输出值或空串
  node -e '
    const fs = require("fs");
    let m; try { m = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(0); }
    try { const v = eval(process.argv[2]); if (v !== undefined && v !== null) process.stdout.write(typeof v === "object" ? JSON.stringify(v) : String(v)); } catch { /* 取不到即空 */ }
  ' "$1" "$2" 2>/dev/null || true
}
mtest() { # $1=json 文件 $2=JS 布尔表达式（变量 m 已注入）；真→exit 0
  node -e '
    const fs = require("fs");
    let m; try { m = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
    try { process.exit(eval(process.argv[2]) ? 0 : 1); } catch { process.exit(1); }
  ' "$1" "$2" 2>/dev/null
}

check_one() {
  local dir="$1"
  local name
  name="$(basename "$dir")"
  [[ "$name" == *.bak-* ]] && { log_ok "$name (backup, skipped)"; return 0; }

  local fails=0 warns=0
  echo
  echo "─── $name ───"

  # manifest 是运行时权威，但**只有被挂载声明的目录才需要它**
  # （2026-12-13，与 verify-manifests.mjs:18-22 同一判据 —— 那里早就修订过，
  #  本脚本没跟上，长期把三类非插件报成 FAIL）：
  #   · agint-quality  嵌套父容器：patch 里挂的是它的子模块，父目录本就不该有 manifest
  #   · agint-session-extract / agint-session-source  被别的插件 import 的库，不挂载
  #   · _shared        测试桩
  # 判据来源：cordis.patch.yml 里**直接挂在 lib/ 下**的 entry 路径。
  # ⛔ 只收 `./plugins/<name>/lib/` 这一形态：`agint-quality` 是 cordis:group 容器，
  #    它的子模块写成 `./plugins/agint-quality/agint-quality-contract/lib/…`，
  #    多一段路径 —— 用宽口径（只认 id 出现）会把父容器误判成需要 manifest 的插件。
  local declared=""
  if [ -f "$repo_root/cordis.patch.yml" ]; then
    declared="$(grep -oE '\./plugins/[a-z0-9-]+/lib/' "$repo_root/cordis.patch.yml" 2>/dev/null \
      | sed 's|^\./plugins/||; s|/lib/$||' | sort -u)"
  fi
  local needs_manifest=0
  if [ -n "$declared" ] && printf '%s\n' "$declared" | grep -qx "$name"; then
    needs_manifest=1
  fi

  local mf="$dir/manifest.json"
  if [ -f "$mf" ]; then
    log_ok "manifest.json 存在"
  elif [ "$needs_manifest" -eq 1 ]; then
    log_err "manifest.json 缺失（该目录已在 cordis.patch.yml 声明）"
    fails=$((fails + 1))
  else
    log_warn "manifest.json 缺失（未在 patch 声明 ⇒ 库/meta/测试桩，非插件）"
    warns=$((warns + 1))
  fi

  local pkg="$dir/package.json"
  if [ -f "$pkg" ]; then
    log_ok "package.json 存在"
  elif [ "$needs_manifest" -eq 1 ]; then
    log_err "package.json 缺失"
    fails=$((fails + 1))
  else
    log_warn "package.json 缺失（未在 patch 声明 ⇒ 非插件目录）"
    warns=$((warns + 1))
  fi

  local rdm="$dir/README.md"
  if [ -f "$rdm" ]; then
    log_ok "README.md 存在"
  else
    log_warn "README.md 缺失（维度 7 docs）"
    warns=$((warns + 1))
  fi

  local cl="$dir/CHANGELOG.md"
  if [ -f "$cl" ]; then
    log_ok "CHANGELOG.md 存在"
  else
    log_warn "CHANGELOG.md 缺失（维度 8 changelog）"
    warns=$((warns + 1))
  fi

  local test_entry
  test_entry="$(mget "$mf" 'm.tests && m.tests.entry')"
  if [ -z "$test_entry" ]; then
    test_entry="test/smoke.mjs"  # 兜底：旧 manifest 缺 tests.entry
  fi
  local test="$dir/$test_entry"
  if [ -f "$test" ]; then
    log_ok "tests.entry=$test_entry 存在"
  else
    log_warn "tests.entry=$test_entry 缺失（维度 6 tests）"
    warns=$((warns + 1))
  fi

  # ── 维度 9: runtime-contract ──
  # Cordis waterfall 监听契约扫描 —— 防止坏监听器静默吞掉瀑布结果
  # （2026-09 智进 + DSH web 全栈工具崩盘事故根因）
  #
  # waterfall 事件：监听器必须调 next() 把链传下去，否则 dsh-tools 读
  # decision.kind 时 undefined。坏写法 `ctx.on('tools/post-execute', () => {})`
  # 在挂载阶段不报错（loader 不知道该事件是不是 waterfall），但运行时把所有
  # 工具调用炸成 `Cannot read properties of undefined (reading 'kind')`。
  local lib="$dir/lib/index.js"
  if [ -f "$lib" ]; then
    # 已知 waterfall 事件名（DSH 文档声明）。新增 waterfall 事件时同步更新。
    # 用 perl 一次性扫两类违例（不需要 ripgrep，perl 在 Win/Mac/Linux 都有）
    #   1. 体为空 / 不调 next 的监听器（=> {...} / => async (...) => {...}）
    #   2. 体非空但完全没 next( 调用
    local perl_out
    perl_out="$(perl -0777 -ne '
      my $file = $ARGV;
      my @hits;
      while (m{
        ctx\.on\(\s*['"'"'\"](
          tools/(?:pre-execute|post-execute|ptc-dispatch-log)
          | agent/pre-step
        )['"'"'\"]
        \s*,\s*(async\s+)?
        (?:\(([^)]*)\)|(\w+))
        \s*=>\s*\{((?:[^{}]|\{[^{}]*\})*)\}
      }gxs) {
        my ($evt, $async, $args1, $argname, $body) = ($1, $2, $3, $4, $5);
        my $args = defined($args1) ? $args1 : $argname;
        # next 必须以独立 token 出现，避免误中 nextStep / nextTick 等
        my $has_next = ($body =~ /\bnext\s*\(/);
        my $trim = $body; $trim =~ s/^\s+|\s+$//g;
        my $empty = ($trim eq "");
        if ($empty) {
          push @hits, sprintf("EMPTY: %s (args: %s)\n", $evt, $args);
        } elsif (!$has_next) {
          push @hits, sprintf("NO_NEXT: %s (args: %s)\n  body: %s\n", $evt, $args, $body);
        }
      }
      if (@hits) { print "RUNTIME_CONTRACT_FAIL\n", @hits; }
      else { print "RUNTIME_CONTRACT_OK\n"; }
    ' "$lib" 2>/dev/null)"
    local first_line
    first_line="$(echo "$perl_out" | head -n1)"
    if [ "$first_line" = "RUNTIME_CONTRACT_OK" ]; then
      log_ok "runtime-contract: 所有 waterfall 监听器符合契约"
    elif [ "$first_line" = "RUNTIME_CONTRACT_FAIL" ]; then
      log_err "维度 9 runtime-contract 违例："
      echo "$perl_out" | tail -n +2 | sed 's/^/    /'
      fails=$((fails + 1))
    else
      log_warn "未装 perl，跳过维度 9 runtime-contract 深度扫描"
    fi
  fi

  # ── 深度校验（manifest 存在时跑）──
  # Sprint 10 #6 收口：双兼容 .spec.* 和顶层（仓内不一致，老插件用 spec 包裹，Sprint 10 新插件用顶层）
  # 见 reviews/2026-08-30-周复盘.md 与 Sprint 10 #4 收口报告
  if [ -f "$mf" ]; then
    # 1. contract — 兼容 .spec.cordis.* 与顶层 cordis.*
    if ! mtest "$mf" '((m.spec && m.spec.cordis && m.spec.cordis.inject != null && m.spec.cordis.provides != null) || (m.cordis && m.cordis.inject != null && m.cordis.provides != null))'; then
      log_warn "manifest 缺 cordis.inject + cordis.provides（维度 1 contract）"
      warns=$((warns + 1))
    fi
    # 2. storage — 兼容 .spec.storage.domains 与顶层 storage.domains
    # 空数组 = 0 域合法（无状态 plugin 如 sandbox / cron helper），不报 WARN。
    if ! mtest "$mf" '(Array.isArray(m.spec && m.spec.storage && m.spec.storage.domains) || Array.isArray(m.storage && m.storage.domains))'; then
      log_warn "manifest 缺 storage.domains 数组（维度 2 storage）"
      warns=$((warns + 1))
    fi
    # 3. deps — 兼容 .spec.dependencies 与顶层 dependencies
    if ! mtest "$mf" '((m.spec && m.spec.dependencies != null) || m.dependencies != null)'; then
      log_warn "manifest 缺 dependencies（维度 3 deps）"
      warns=$((warns + 1))
    fi
    # 4. permissions — 兼容 .spec.permissions 与顶层 permissions
    if ! mtest "$mf" '((m.spec && m.spec.permissions != null) || m.permissions != null)'; then
      log_warn "manifest 缺 permissions（维度 4 permissions）"
      warns=$((warns + 1))
    fi
    # 5. lifecycle — 静态扫 setInterval / setTimeout 看有没有注册 disposer
    if [ -f "$lib" ]; then
      local has_interval=false has_disposer=false
      grep -qE 'setInterval|setTimeout' "$lib" 2>/dev/null && has_interval=true
      grep -qE 'ctx\.effect|\.dispose' "$lib" 2>/dev/null && has_disposer=true
      if $has_interval && ! $has_disposer; then
        log_warn "lib/index.js 用了 setInterval/setTimeout 但没看到 ctx.effect dispose（维度 5 lifecycle）"
        warns=$((warns + 1))
      else
        log_ok "lifecycle: disposer 已注册或未发现裸 timer"
      fi
    fi

    # ── 维度 5.5 (soft warning, v0.4 新增): 跨平台 fixture ──
    # plugin 的 permissions.fs 非空时，建议 smoke 含 forward-slash + native-sep
    # 路径 case。避免「Linux 写 Windows 跑」的跨平台路径 bug 漏到 prod
    # （参考 agint-wiki v0.4 教训 docs/lessons/v0.4-wiki-windows-path-escape.md）。
    local fs_perm
    fs_perm="$(mget "$mf" '(Array.isArray(m.spec && m.spec.permissions && m.spec.permissions.fs) ? m.spec.permissions.fs : Array.isArray(m.permissions && m.permissions.fs) ? m.permissions.fs : []).join(",")')"
    if [ -n "$fs_perm" ]; then
      local test="$dir/$test_entry"
      if [ -f "$test" ]; then
        local has_fwd has_evil
        has_fwd="$(grep -cE "['\"][a-zA-Z0-9_./-]*[a-zA-Z0-9_.-]+\.md['\"]" "$test" 2>/dev/null || true)"
        has_evil="$(grep -cE '\.\./' "$test" 2>/dev/null || true)"
        if [ "${has_fwd:-0}" -lt 1 ] || [ "${has_evil:-0}" -lt 1 ]; then
          log_warn "permissions.fs 非空但 smoke 缺跨平台 fixture（建议加 forward-slash 路径 + ../escape 负向 case，详见 plugin-preflight 第 2 步补强）"
          warns=$((warns + 1))
        fi
      fi
    fi
  fi

  # ── 维度 10 (soft warning, 2026-09-09 提案 57541772): 文档-代码公式一致性 ──
  # plugin 的 README.md / CHANGELOG.md 写了加权合成公式，但 plugins/ 全仓
  # 无对应实现代码——属"schema only"型脱节。读者照公式找代码会落空。
  # 触发背景：HARM 加权公式 0.2·H + 0.3·A + 0.3·R + 0.2·M 在 4 处文档命中，
  # plugins/ 0 实现（policy 决策走 quality-eval 5 维加权）。
  # 检测委托给 node bin/_verify-dim10.mjs（自实现 JS 正则遍历，advisory）。
  # 独立于 jq 块（dim10 不需要 jq，node 即可）。
  # 路径：用 BASH_SOURCE 拿 plugin-check.sh 自身位置，避免 $0 被外部传入相对路径
  if command -v node >/dev/null 2>&1; then
    local dim10_script_self="${BASH_SOURCE[0]:-$0}"
    local dim10_script_dir
    dim10_script_dir="$(cd "$(dirname "$dim10_script_self")" 2>/dev/null && pwd)"
    local dim10_script="${dim10_script_dir}/_verify-dim10.mjs"
    if [ -f "$dim10_script" ]; then
      # MSYS 路径 → Windows 路径（避免 node 报 ERR_UNSUPPORTED_ESM_URL_SCHEME）
      # 注意：node 不能用带反斜杠的路径配 forward-slash cwd，bash 反斜杠吃转义
      # → 一律用 cygpath -w 转 Windows 反斜杠路径，但 node 在 Windows 原生下可直接吃
      # → 实测：传 forward-slash 路径 + 用 //D:/... 形式最稳
      local dim10_msys=""
      if command -v cygpath >/dev/null 2>&1; then
        dim10_msys="$(cygpath -w "$dim10_script" 2>/dev/null || printf '%s' "$dim10_script")"
      else
        dim10_msys="$dim10_script"
      fi
      # 不 cd 到 pluginDir（避免 cwd 改变后 node 路径被 bash 反斜杠转义吃错）
      # node 脚本内部自己用 resolve(pluginDir) 即可
      local dim10_out
      dim10_out="$(node "$dim10_msys" "$dir" 2>&1)" || true
      if [ -n "$dim10_out" ]; then
        local dim10_warn_count
        dim10_warn_count="$(printf '%s\n' "$dim10_out" | grep -c '^\s*\[WARN\]' || true)"
        if [ "${dim10_warn_count:-0}" -gt 0 ]; then
          log_warn "维度 10 文档-代码脱节：${dim10_warn_count} 处公式在 README/CHANGELOG 但 plugins/ 无对应实现（详见下方 + bin/_verify-dim10.mjs）"
          printf '%s\n' "$dim10_out" | sed 's/^/    /'
          warns=$((warns + dim10_warn_count))
        fi
      fi
    fi
  fi

  # ── 维度 11 (soft warning, 2026-09-29 提案): observability-reachability ──
  # 第 3 层「观测侧假绿」：service 可以在返回值上挂诊断字段，工具的 render 却
  # 不必消费它——这个差集没有任何检查覆盖，于是「算出来了但看不见」。
  # 实例（2026-09-29 实测，6e2992f 修复前）：lib/gateway.js 把 channel 自报的
  # status / initError / queuedSignals / detectors 挂到 result.health，而
  # input_gateway_channel_status 的 render 只拼 channelId / type / enabled /
  # quota / lastFetch / counters / lastError，不读 v.health —— health.initError
  # 在工具输出里不可见，「订阅失败」与「订阅成功」的输出完全一致。
  #
  # 先只查高危字段：挂上返回值的目的就是被人或被模型看见，没人消费几乎总是
  # bug。全字段差集 + 忽略名单（`_` 前缀 / 调试透传 / 内部字段）留到下一步；
  # 本维度定位是「抓明显的漏」而非完备证明——跨文件 service 方法、运行时拼装
  # 的返回对象会漏检，结论表述不能夸大。warn 不设 fail。
  # 参考：wiki/AGINT/观测侧假绿-识别与排查.md
  if command -v node >/dev/null 2>&1 && [ -d "$dir/lib" ]; then
    local dim11_out
    dim11_out="$(
      PLUGIN_DIR="$dir" node 2>/dev/null <<'DIM11_JS' || true
        const fs = require("fs"), path = require("path");
        const dir = process.env.PLUGIN_DIR || "";
        const lib = path.join(dir, "lib");
        if (!fs.existsSync(lib)) process.exit(0);

        // 高危字段：这些字段挂上返回值的目的就是被看见，没被 render 消费几乎总是 bug
        const HIGH_RISK = new Set([
          "health", "diagnostics", "diagnostic", "initError", "lastError",
          "counters", "quota", "usage", "errors", "warnings", "metrics", "alerts"
        ]);

        const files = [];
        (function walk(d) {
          let entries = [];
          try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
          for (const e of entries) {
            if (e.name === "node_modules" || e.name.charAt(0) === ".") continue;
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (/\.(js|mjs|cjs)$/.test(e.name)) files.push(p);
          }
        })(lib);

        const lineOf = (t, i) => t.slice(0, i).split("\n").length;
        const blockAt = (t, from) => {
          const i = t.indexOf("{", from);
          if (i < 0) return null;
          let depth = 0;
          for (let j = i; j < t.length; j++) {
            if (t[j] === "{") depth++;
            else if (t[j] === "}" && --depth === 0) return t.slice(i, j + 1);
          }
          return null;
        };

        // (1) service 侧产出：execute 返回对象上挂的字面量字段
        //     a) result.<field> = ...   b) return { field, ... }
        const produced = new Map();
        const sources = [];
        const note = (site, field) => {
          if (!produced.has(field)) produced.set(field, []);
          produced.get(field).push(site);
        };
        for (const f of files) {
          const t = fs.readFileSync(f, "utf8");
          sources.push({ f: f, t: t });
          let m;
          const reAssign = /\bresult\s*\.\s*([A-Za-z_$][\w$]*)\s*=/g;
          while ((m = reAssign.exec(t)) !== null) {
            note(path.relative(dir, f) + ":" + lineOf(t, m.index), m[1]);
          }
          const reReturn = /\breturn\s*\{([^{}]*)\}/g;
          while ((m = reReturn.exec(t)) !== null) {
            for (const raw of m[1].split(",")) {
              const piece = raw.trim();
              if (!piece || piece.slice(0, 3) === "...") continue;
              const key = piece.split(":")[0].trim();
              if (/^[A-Za-z_$][\w$]*$/.test(key)) {
                note(path.relative(dir, f) + ":" + lineOf(t, m.index), key);
              }
            }
          }
        }
        if (produced.size === 0) process.exit(0);

        // (2) render 侧消费：任何 defineTool 的 render 体里读到的字段
        const rendered = new Set();
        for (const src of sources) {
          const t = src.t;
          const reTool = /\bdefineTool\s*\(/g;
          let tm;
          while ((tm = reTool.exec(t)) !== null) {
            const body = blockAt(t, tm.index + tm[0].length);
            if (!body) continue;
            const reRender = /(?:^|[\s,{])render\s*[:(]/g;
            let rm;
            while ((rm = reRender.exec(body)) !== null) {
              const rbody = blockAt(body, rm.index + rm[0].length);
              if (rbody) {
                const reRead = /[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)/g;
                let pm;
                while ((pm = reRead.exec(rbody)) !== null) rendered.add(pm[1]);
              }
              // render({ a, b }) 形状的解构参数也算消费
              const sig = body.slice(rm.index, rm.index + 240);
              const dm = /\(\s*\{([^{}]*)\}/.exec(sig) || /[:(]\s*\{([^{}]*)\}/.exec(sig);
              if (dm) {
                for (const raw of dm[1].split(",")) {
                  const key = raw.split(":")[0].replace(/=.*$/, "").trim();
                  if (/^[A-Za-z_$][\w$]*$/.test(key)) rendered.add(key);
                }
              }
            }
          }
        }

        // (3) 差集：service 产出了、但全插件没有任何 render 读过的字段
        const out = [];
        for (const [field, sites] of produced) {
          if (!HIGH_RISK.has(field) || rendered.has(field)) continue;
          const shown = sites.slice(0, 3).join(", ");
          out.push(field + " <- " + shown + (sites.length > 3 ? " (+" + (sites.length - 3) + " more)" : ""));
        }
        out.sort();
        if (out.length > 0) process.stdout.write(out.join("\n") + "\n");
DIM11_JS
    )"
    if [ -n "$dim11_out" ]; then
      local dim11_n
      dim11_n="$(printf '%s\n' "$dim11_out" | grep -c '[^[:space:]]' || true)"
      log_warn "维度 11 observability-reachability：${dim11_n} 个高危字段 service 返回里有、但没有任何 tool render 消费（详见下方 + wiki/AGINT/观测侧假绿-识别与排查.md）"
      printf '%s\n' "$dim11_out" | sed 's/^/    /'
      warns=$((warns + dim11_n))
    fi
  fi

  # 汇总
  if [ "$fails" -gt 0 ]; then
    printf '  → %s%d fail%s, %d warn\n' "$RED" "$fails" "$RST" "$warns"
    return 1
  elif [ "$warns" -gt 0 ]; then
    printf '  → 0 fail, %s%d warn%s\n' "$YEL" "$warns" "$RST"
    return 0
  else
    log_ok "11 维度全过（含维度 11 observability-reachability）"
    return 0
  fi
}

# ── K19 schema 护栏（2026-09-09 加入）──
# 背景：工具参数里每个 `type: "object"` 都必须显式声明 additionalProperties，
# 否则 dsh 的 ajv 严格模式会拒绝挂载**整条 preset**，UI 只冒泡成一句
# "Failed to fetch"，排查成本极高（2026-09-09 实测，dsh 直接起不来）。
#
# 为什么挂在这里：护栏「写了但没人跑」等于没写——这正是 K19 当初翻车的根因
# （约定早已写在文件头注释里，但没有自动校验，照样漏）。接入 plugin-check
# 让它每次准入检查都自动跑一遍。默认扫 $PLUGINS_ROOT（宿主运行副本，真正被
# dsh 加载的那份）；可用 K19_SCAN_ROOT 覆盖。
k19_guard() {
  local repo_root out
  repo_root="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)"

  # MSYS 的 /c/... /d/... 这类路径 Windows 原生 node 解析不了（会当相对路径，
  # 报 "Cannot find module"），传给 node 前一律 cygpath 转成 C:\... D:\...
  local to_win='printf %s'
  command -v cygpath >/dev/null 2>&1 && to_win='cygpath -w'

  if ! command -v node >/dev/null 2>&1; then
    log_warn "未装 node，跳过 schema 护栏"
    return 0
  fi

  local scan_root="$PLUGINS_ROOT"
  if command -v cygpath >/dev/null 2>&1; then
    scan_root="$(cygpath -w "$PLUGINS_ROOT" 2>/dev/null || printf '%s' "$PLUGINS_ROOT")"
  fi

  # 两个护栏都跑：
  #   ① test/schema-guard.test.mjs       —— K19（additionalProperties）/ K20（required:false）
  #   ② test/tool-output-schema.test.mjs —— 工具 output.schema 的**语义**护栏：
  #      直接用宿主在跑的那份 dsh-tools 真编译一遍（编译不过就抛）。
  #      2026-10-21 起接替 K21 —— K21 按正则扫源码，前提写错，造出 331 处假警报。
  local guard guard_win
  for guard in "$repo_root/test/schema-guard.test.mjs" "$repo_root/test/tool-output-schema.test.mjs"; do
    if [ ! -f "$guard" ]; then
      log_warn "未找到 $guard，跳过该护栏"
      continue
    fi
    guard_win="$($to_win "$guard" 2>/dev/null)" || guard_win="$guard"
    echo
    echo "─── schema 护栏：$(basename "$guard")（扫描 $scan_root）───"
    if out="$(K19_SCAN_ROOT="$scan_root" node --test "$guard_win" 2>&1)"; then
      log_ok "$(basename "$guard") 全过"
    else
      # 2026-10-21 修：原来这里硬写「K19 违例：未声明 additionalProperties」，
      # 实际失败的可能是 K20 / K21 任何一条 => 报错文案与真实判据对不上，
      # 排查时会被文案带偏（K21 那次就带偏了一轮：文案说 K19，真因是 K21）。
      # 现在把 node --test 实际报出的失败用例名与断言原样透出。
      log_err "$(basename "$guard") 有用例失败 —— 下面是 node --test 的原始输出"
      printf '%s\n' "$out" | sed -n '/failing tests:/,$p' | sed 's/^/    /' | head -40
      printf '%s\n' "$out" | grep -E '^(✔|✖|ℹ (tests|pass|fail))' | sed 's/^/    /' | head -40
    fi
  done
  return 0
}

# 主逻辑
case "${1:-}" in
  --help|-h)
    cat <<EOF
Usage: plugin-check.sh [--all | <plugin-dir>...]

ENV:
  DSH_PLUGINS_ROOT   default \$DSH_HOME/profiles/<本机 profile>/plugins（读 .agint-bundle/profile.json）
  K19_SCAN_ROOT      K19 schema 护栏的扫描根（默认随 DSH_PLUGINS_ROOT）

Lint 模式：失败/警告都不阻断，只列缺失项。
详见 $SPEC_URL
EOF
    ;;
  --all|"")
    shift || true
    k19_guard
    if [ -d "$PLUGINS_ROOT" ]; then
      for d in "$PLUGINS_ROOT"/agint-*/; do
        [ -d "$d" ] || continue
        check_one "$d" || true
      done
    fi
    ;;
  *)
    for d in "$@"; do
      check_one "$d" || true
    done
    ;;
esac

echo
echo "─── plugin-check 完成（lint 模式，不阻断） ───"

# ── L0 FROZEN 契约门禁 ──────────────────────────────────────────────────────
# 这条**阻断**（上面的 lint 不阻断，是两回事）。
# AGENTS.md 与 docs/evolution-framework.md §8.2 都写「CI 任务检测到 L0 字段修改
# 自动失败」，但该检测此前从未实现 —— bin/ 下无任何脚本 grep FROZEN、
# .github/workflows 目录不存在，即这条护栏是纸面约定。
# 现在补上：FROZEN 契约被改动 ⇒ exit 1。
# 放行只能显式 `node bin/check-l0-frozen.mjs --update`，且那仍需人类多签 +
# 7 天影子 + major 版本 —— 本检查替代不了多签，只替代「没人发现」。
L0_SCRIPT="$(dirname "$0")/check-l0-frozen.mjs"
if [ -f "$L0_SCRIPT" ]; then
  echo
  echo "─── L0 FROZEN 契约检查 ───"
  if command -v node >/dev/null 2>&1; then
    if node "$L0_SCRIPT"; then
      echo "  [PASS] L0 FROZEN 契约未变更"
    else
      echo "  [FAIL] L0 FROZEN 契约被改动（见上方明细）—— 这是 L0 变更，需人类多签 + 7 天影子 + major 版本"
      exit 1
    fi
  else
    # 2026-10-07 改 fail-closed：这是真阻断位，无 node 的机器上跳过 = 门禁形同虚设
    # （L0 契约被改了照样全绿 exit 0）。宁可拒跑逼环境修好，不放行假绿。
    echo "  [FAIL] node 不可用，L0 检查无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

# ── addFailure 值域门禁（阻断） ─────────────────────────────────────────────
# 2026-10-06 老板拍板 §6-3 接入。背景（docs/立项-失败供料通道修复-20261006.md）：
# 全仓曾有多少个越界字面量就丢多少条静默供料（14 调用点 7 死）。evolution-memory
# 0.6.14 已在入口归一化兜底，这条门禁防**复发**：新调用点传映射表外的值 ⇒ 阻断，
# 逼作者把它加进 FAILURE_CATEGORY_MAP（语义决策）而不是靠兜底静默吞进 other 桶。
AF_SCRIPT="$(dirname "$0")/check-addfailure-callers.mjs"
if [ -f "$AF_SCRIPT" ]; then
  echo
  echo "─── addFailure 值域检查 ───"
  if command -v node >/dev/null 2>&1; then
    if node "$AF_SCRIPT"; then
      echo "  [PASS] addFailure 调用点值域全部在 枚举∪映射表 内"
    else
      echo "  [FAIL] 存在越界 category/severity 字面量（见上方明细）—— 新增语义请进 FAILURE_CATEGORY_MAP 并经老板认可，或改用既有枚举值"
      exit 1
    fi
  else
    # 2026-10-07 改 fail-closed（同上 L0 段理由）：无 node = 检查跑不了 = 拒绝放行
    echo "  [FAIL] node 不可用，addFailure 值域检查无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

# ── patch YAML 预检门禁（阻断） ────────────────────────────────────────────
# 2026-10-20 事故接入：cordis.patch.yml 里两行 `!!js` 写成 js-yaml 不认的形态
# （反引号模板 / 多行块集合）⇒ 整份 bundle patch 解析失败 ⇒ dsh 打了
# `skipping profile bundle "@agint/host"` 就照常启动，智进 preset 与全部 agint-*
# 服务一起消失，界面上没有任何报错。哈希一致、语法检查都发现不了它，
# 只有「用 dsh 同款 schema 真解析一遍」能发现 ⇒ 设为阻断位。
PY_SCRIPT="$(dirname "$0")/check-patch-yaml.mjs"
if [ -f "$PY_SCRIPT" ]; then
  echo
  echo "─── patch YAML 预检（与 dsh 同 schema）───"
  if command -v node >/dev/null 2>&1; then
    if node "$PY_SCRIPT"; then
      echo "  [PASS] 所有 patch 文件可解析"
    else
      echo "  [FAIL] patch 文件解析失败 —— dsh 会静默跳过整个 bundle（插件与 preset 一起消失）"
      exit 1
    fi
  else
    echo "  [FAIL] node 不可用，patch YAML 预检无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

# ── 能力边界门禁（阻断） ────────────────────────────────────────────────────
# 2026-10-21 接入：docs/capability-boundary.md 把「这件事该 dsh 做还是 AGINT 做」
# 写成了契约，但契约停在文档里就只是会被人忘记的话。本门禁把它可机械判定的
# 三条变成红灯：机器私有绝对路径入库 / 宿主层能力自建 / 新插件未在归属表里裁决。
# 基线对账：存量欠账记在 docs/boundary-baseline.json（只报 INFO，不阻断），
# 新增越界 exit 1 —— 一上来就全红的门禁会被立刻绕过，所以存量显式记账。
BND_SCRIPT="$(dirname "$0")/check-boundary.mjs"
if [ -f "$BND_SCRIPT" ]; then
  echo
  echo "─── 能力边界门禁（宿主层/进化层/载体层）───"
  if command -v node >/dev/null 2>&1; then
    if node "$BND_SCRIPT"; then
      echo "  [PASS] 无新增越界"
    else
      echo "  [FAIL] 新增能力边界越界 —— 改用 dsh 上游能力，或在 docs/boundary-baseline.json 登记理由"
      exit 1
    fi
  else
    echo "  [FAIL] node 不可用，能力边界门禁无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

# ── dsh 兼容门禁（阻断）：宿主版本必须等于门禁判据版本 ──────────────────────
# 2026-10-21 接入：本仓有三份 dsh —— 真实宿主（Electron 的 resources/app.asar）、
# 解析根（$DSH_HOME/.agint-deps/dsh-runtime，插件实际 import 的那份）、
# 门禁判据（仓内 node_modules）。宿主升级而另两份不动时，门禁对着旧副本说
# "兼容" ⇒ **假绿**：门禁说没事，实际 AGINT 的插件跑在旧 dsh 上。
#
# 本门禁把「真实宿主版本」拉进判据：宿主版本 ≠ 判据版本 ⇒ 红灯。
#
# ⚠️ 宿主查不到时（Linux 机器没有 app.asar / 未配 DSH_HOST_APP_ASAR）⇒
#   只报 INFO「没查」，**不阻断** —— 查不到不是"不一致"，不能把别的机器堵死。
DSH_COMPAT_SCRIPT="$(dirname "$0")/check-dsh-compat.mjs"
if [ -f "$DSH_COMPAT_SCRIPT" ]; then
  echo
  echo "─── dsh 兼容门禁（宿主版本对照）───"
  if command -v node >/dev/null 2>&1; then
    if node "$DSH_COMPAT_SCRIPT"; then
      echo "  [PASS] dsh 兼容检查通过（含宿主版本对照）"
    else
      echo "  [FAIL] dsh 兼容检查不通过 —— 宿主版本与门禁判据不一致或存在悬挂包名"
      exit 1
    fi
  else
    echo "  [FAIL] node 不可用，dsh 兼容门禁无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

# ── LLM 模型选择单一真源门禁（阻断） ────────────────────────────────────────
# 2026-11-15 接入：调 LLM 的插件必须读宿主 agentDefaultModel.currentSelection()，
# 且写进 lib 的兜底 provider/model/推理档位必须与宿主 profile 的
# llm-pi-ai.providers.*.models[].id 逐字一致。
# 历史上三次静默事故都出在这份漂移（dream P1 从未真正跑通 / reasoningEfforts 不
# 被支持导致 promoted 恒 0 / 旧 subagents.start 让四个插件恒失败），靠人肉同步必复发。
# 找不到宿主 patch 或 js-yaml 时脚本 exit 2 ⇒ 这里一并红灯，**绝不假绿**。
LLM_PARITY_SCRIPT="$(dirname "$0")/check-llm-selection-parity.mjs"
if [ -f "$LLM_PARITY_SCRIPT" ]; then
  echo
  echo "─── LLM 模型选择漂移门禁 ───"
  if command -v node >/dev/null 2>&1; then
    if node "$LLM_PARITY_SCRIPT"; then
      echo "  [PASS] 兜底常量与宿主模型目录一致，且所有 LLM 插件读宿主选择"
    else
      echo "  [FAIL] 模型选择漂移 —— 先改宿主 profile 或同步插件兜底值，别让运行时静默调旧模型"
      exit 1
    fi
  else
    echo "  [FAIL] node 不可用，模型选择门禁无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

# ── 机器级环境配置门禁（阻断） ────────────────────────────────────────────────
# 2026-11-18 接入（多机配置分层步3）：三台机器（Windows/NAS/麒麟）共用本仓，
# 机器私有路径走 env（$DSH_HOME/.env + 启动注入）。本门禁查三件事：
# 必填通道没配 / 配了不存在的路径 / 有人把绝对路径硬编码回源码。
# 历史事故：repoRoot 兜底指错路 ⇒ ledger-anchor 每晚 ENOENT、driver 静默停 commit。
ENV_CONFIG_SCRIPT="$(dirname "$0")/validate-env-config.mjs"
if [ -f "$ENV_CONFIG_SCRIPT" ]; then
  echo
  echo "─── 机器级环境配置门禁 ───"
  if command -v node >/dev/null 2>&1; then
    if node "$ENV_CONFIG_SCRIPT" --strict --repo-root="$(cd "$(dirname "$0")/.." && pwd)"; then
      echo "  [PASS] 机器通道配齐且路径存在，源码无硬编码机器路径"
    else
      echo "  [FAIL] 机器级环境配置有问题 —— 按 machine-env.example 补 \$DSH_HOME/.env，或去掉硬编码路径"
      exit 1
    fi
  else
    echo "  [FAIL] node 不可用，环境配置门禁无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

# ── 事件快路径配置门禁（阻断） ────────────────────────────────────────────────
# 2026-12-03 接入（提案 268d0850）：v0.28.0 的「收口」把 eventTrigger.enabled 从
# patch.yml 整段删掉，代码/单测/README 全都没变 ⇒ 桥静默回到默认关，策展事件
# 快路径聋了 16 天（skills-change 的 deliveries 自 2026-11-17T11:50 起只含 curator）。
# 四道既有门禁都不查「配置里的开关」，所以必须单独一条。
EVENT_TRIGGER_SCRIPT="$(dirname "$0")/check-event-trigger-config.mjs"
if [ -f "$EVENT_TRIGGER_SCRIPT" ]; then
  echo
  echo "─── 事件快路径开关门禁 ───"
  if command -v node >/dev/null 2>&1; then
    if node "$EVENT_TRIGGER_SCRIPT"; then
      echo "  [PASS] eventTrigger.enabled 与桥的重试护栏都在位"
    else
      echo "  [FAIL] 事件快路径开关丢了 / 被关了 / 重试护栏被删 —— 别让它再静默失聪一次"
      exit 1
    fi
  else
    echo "  [FAIL] node 不可用，事件快路径门禁无法执行 —— 拒绝放行（fail-closed）"
    exit 1
  fi
fi

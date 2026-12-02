# nmodp

**在离线机器上，把工程里 `node_modules` 的依赖发布到内网 Nexus，让团队其他人 `npm install` 时直接从私服拉。**

联网机器 `npm install` → 整个工程（含 `node_modules`）拷进内网 → 离线机一条命令发到私服 → 团队正常装依赖。

```
 联网机器                离线机器（内网）                   团队开发机（内网）
┌──────────┐   拷贝    ┌───────────────────────┐        ┌──────────────────┐
│ npm i    │ ────────▶ │ nmodp mirror  ──┐     │        │ npm install /    │
│ node_mod │           │ nmodp relock    │     │        │ npm ci           │
└──────────┘           └─────────────────┼─────┘        └────────┬─────────┘
                                          ▼                       │
                                   ┌──────────────┐              │
                                   │ Nexus        │ ◀────────────┘
                                   │ npm hosted   │
                                   └──────────────┘
```

全程不需要公网，也不需要 npm cache。已用 `unshare -n` 断网实测（见下文）。

---

## 一、三步走

```bash
# ① 离线机器上，进入那个带 node_modules 的工程
cd /data/offline-project

nmodp mirror \
  --registry https://nexus.corp.com/repository/npm-hosted/ \
  --user deployer --pass '******'

# ② 用私服重新生成一份 lockfile（原因见下一节，这步不能省）
nmodp relock --registry https://nexus.corp.com/repository/npm-hosted/

# ③ 给团队生成 .npmrc
nmodp npmrc --registry https://nexus.corp.com/repository/npm-hosted/ --write .npmrc
```

然后把工程（新的 `package-lock.json` + `.npmrc`）发给团队，他们执行：

```bash
npm ci        # 或 npm install
```

### 用到的账号

`mirror` 需要**写权限**（发布包）。团队只需要**读权限**：

```bash
# 方式一：Nexus 开启匿名读（推荐，开发机不用配密码）
#   Security → Anonymous → 给 anonymous 组加 nx-repository-view-npm-*-read / -browse

# 方式二：给团队发只读账号
nmodp npmrc --registry https://nexus.corp.com/repository/npm-hosted/ \
  --user reader --pass '******' --write .npmrc
```

---

## 二、为什么必须有 `relock`

这是个真实存在的问题，不是保险起见：

1. 离线机器上**没有 npm 缓存**（依赖是拷过来的），所以每个包只能从 `node_modules` 目录**重新打包**；
2. 老包的原始 tarball 由旧版 npm 生成（gzip 头、文件顺序、mtime 都不同），新版 npm 重新打包后**字节必然变化**；
3. lockfile 里记的是原始 tarball 的 `integrity`，`npm ci` 会严格校验 → **`EINTEGRITY` 报错**。

实测 69 个包的工程里，**37 个**是这种情况。

`relock` 的做法：在一个临时干净目录里，只用 `package.json` 向私服重新解析依赖树，生成一份 `resolved` / `integrity` 全部指向私服的 lockfile。

因为**私服上只有这个工程实际用到的那些版本**，重新解析出来的版本几乎不会漂移。实测：

```
包总数 68 → 68
✓ 版本与原来完全一致，只是 resolved / integrity 重新指向了私服
✓ lockfile 已全部指向 127.0.0.1:8084
```

原文件会自动备份成 `package-lock.json.bak`，发现问题随时回滚。

> 如果你的工程本来就不提交 lockfile（团队都直接 `npm install`），可以跳过这步——`npm install` 不做 integrity 校验，会直接用私服 packument 里的 integrity。

---

## 三、断网实测数据

环境：`unshare -n` 新建网络命名空间，`curl registry.npmjs.org` 确认不可达，只保留 `127.0.0.1` 上的私服。

| 步骤 | 结果 |
|---|---|
| 发布 69 个包（空 cache，全部重新打包） | 0 失败，12 秒 |
| `relock` 重新解析 | 68 个包版本**零漂移** |
| 团队 `npm ci`（空缓存，只读私服） | 69 包 **472ms**，自测通过 |
| 团队 `npm install`（无 lockfile） | 69 包 **651ms**，自测通过 |

复现：

```bash
bash examples/offline-demo.sh
```

脚本会用 `unshare -n` 真的切断公网，跑完整链路（macOS 上退化为不隔离）。

---

## 四、Nexus 侧准备（一次性）

`Settings → Repositories → Create repository → npm (hosted)`

- Name：`npm-hosted`
- **不要**勾 `Allow redeploy`（重复版本会被拒绝，工具会自动跳过，正好用来做增量）
- 保存，地址形如 `https://nexus.corp.com/repository/npm-hosted/`

### 权限

| 用途 | Privileges |
|---|---|
| 发布（离线机/构建机） | `nx-repository-view-npm-*-read`、`-browse`、`-add`、`-edit` |
| 拉取（团队开发机） | `nx-repository-view-npm-*-read`、`-browse` |

`Browse` 必须有，否则 `npm install` 请求 packument 会 403。

### 关于 group 仓库

如果你们已经有 `npm-all`（group = hosted + proxy），**离线团队建议直接指向 `npm-hosted`**：

- 指向 group 时，某个包若不在 hosted，npm 会去 proxy 拿，离线环境会卡到超时；
- 指向 hosted，缺包立刻 404，问题暴露得快。

联网的构建机可以继续用 group。

---

## 五、命令

```bash
# 发布 node_modules 里所有包到私服
nmodp mirror --registry <hosted 地址> [--dir .] [--concurrency 8] [--dry-run]
nmodp mirror ... --npm-cache /custom/.npm     # 手动指定 npm 缓存目录

# 用私服重新生成 lockfile
nmodp relock --registry <hosted 地址> [--dir .] [--out package-lock.json]

# 生成团队 .npmrc（会自动带上 @scope:registry）
nmodp npmrc --registry <hosted 地址> [--write .npmrc]

# 看看这个工程里到底有哪些包会被发布
nmodp mirror --registry ... --dry-run
```

认证三种方式任选：

```bash
--user xxx --pass xxx        # 命令行
export NEXUS_USER=xxx NEXUS_PASS=xxx   # 环境变量（推荐，避免进 shell history）
--token xxx                  # Bearer token
```

自签证书：`--insecure`，或更规范地 `export NODE_EXTRA_CA_CERTS=/path/corp-root.pem`。

### 增量更新

重复执行 `mirror` 即可，已存在的版本会自动跳过（Nexus 返回 403 → 记为 skipped），只有新增的包会被发布。

团队装了新依赖怎么办：把新的 `node_modules` 拷回离线机，**覆盖原目录**后重跑 `mirror` + `relock`。

---

## 六、常见问题

**`npm ci` 报 `EINTEGRITY`**
没执行 `relock`，或者团队用的还是旧 lockfile。重新 `relock` 并把新 lockfile 发出去。

**`npm install` 报 401**
- 私服没开匿名读，团队 `.npmrc` 里也没有凭证 → 用 `nmodp npmrc` 生成一份带凭证的；
- 或凭证过期，重新 `npm login` 对应私服。

**`404 Not Found - GET .../some-pkg`**
私服上没有这个包。通常是团队新加了依赖，回离线机补跑 `mirror`。

**`EPUBLISHCONFLICT` / 403 cannot publish over**
同名版本已存在。正常现象，已自动跳过。要强制覆盖需要 Nexus 那边开 `Allow redeploy`。

**scope 包拿不到（如 `@corp/ui`）**
`.npmrc` 里必须有 `@corp:registry=...`，否则 npm 会按默认 registry（公网）去找。`nmodp npmrc` 在工程目录下执行时会自动扫描并补上。

**native 模块（`.node` 文件）**
发布的是二进制，只在**相同 OS + CPU + Node ABI** 的机器上可用。如果团队环境不一致，让他们在自己机器上 `npm rebuild`（需要编译工具链），或者按平台分别维护一套。

**下载很慢 / 上传 413**
大包在 nginx 反代后面容易被拦，检查 `client_max_body_size`；也可以绕过反代直连 Nexus 的 8081 端口。

**私服换了域名**
packument 里的 tarball 地址是发布时写进去的。Nexus 一般会按仓库地址重写；如果你们前面有多层反代，注意保持地址一致，否则要重新发布。

---

## 七、原理

`mirror` 做的事：

1. 递归扫描 `node_modules`（含嵌套、`@scope`、pnpm 的符号链接结构），得到真实包列表；
2. 读 lockfile 建立 `name@version → integrity` 映射；
3. 能命中本机 npm 缓存就直接取**原始 tarball**（字节与公网一致，最理想）；
4. 命中不了就 `npm pack` 重新打包（`--ignore-scripts`，绝不重跑依赖的安装脚本）；
5. 并发 `npm publish` 到私服，已存在的版本跳过；
6. 校验每个 tarball 的 integrity，与 lockfile 不一致的列出来 —— 这正是 `relock` 的触发条件。

`relock` 做的事：临时目录 → 只放 `package.json` → `npm install --package-lock-only` → 只向私服请求 → 产出新 lockfile → 对比新旧版本差异 → 写回并备份。

---

## 八、备选：整树快照

如果目标不是"让团队装依赖"，而是"把某个能跑的工程原样搬到另一台隔离机器"，用快照更省事，100% 还原（含 `.bin` 软链、native 二进制、安装后被改写的文件）：

```bash
# 联网机
nmodp snapshot --nexus https://nexus.corp.com --repo node-bundles

# 离线机（同一份代码副本）
nmodp restore  --nexus https://nexus.corp.com --repo node-bundles --name my-app
```

存到 Nexus 的 **raw** 仓库（`Create repository → raw (hosted)`），不经过 npm 协议，也就没有 integrity 问题。详见 `nmodp --help`。

---

## 九、安装

纯 ESM，无第三方依赖，只需 `node >= 16` 和 `tar`：

```bash
git clone <this-repo> nmodp && cd nmodp && npm link
# 或直接：node /path/to/nmodp/bin/nmodp.js mirror ...
```

离线机也要有一份，把目录一起拷过去即可。

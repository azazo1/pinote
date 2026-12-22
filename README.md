# Pinote

Pinote 是一款轻量的桌面便签应用, 支持主窗口管理, 便签分组和 tags, Markdown 实时预览, Emacs 光标操作, 多窗口置顶和侧边聚群.

桌面客户端支持 macOS, Windows 和 Linux. macOS 可与全屏空间共存. Windows 支持普通全屏和无边框全屏应用上的置顶, 但不保证覆盖独占全屏程序. Linux X11 支持完整的窗口移动与侧边便签架, Wayland 会按合成器能力降级置顶, 并使用窗口内紧凑列表代替强制移动窗口.

## 开发

Windows 开发和打包需要 Go 工具链来编译避让按键监听程序. 便携版已包含该程序, 使用时无需安装 Go.

```shell
bun install
just dev
```

双击便签顶栏可收起或展开, 拖动顶栏可移动窗口. 浮动便签接近其他便签或当前屏幕边缘时会自动对齐并贴靠, 鼠标靠近侧边球时会缩向球心预览, 松手后确认收纳. 在 macOS 全屏空间中, 便签以辅助窗口共存, 不会挤压全屏应用. 每张便签可以独立收纳到侧边, 直接拖动侧边架中的便签条即可从球中展开并移出, 拖回架内会在光标位置恢复便签条并取消移出. 半圆把手可以沿屏幕右侧拖动并按显示器记住位置, 鼠标离开把手和展开便签后会短暂延迟再收回.

按住 `Command` (Windows 与 Linux X11 为 `Alt`) 时, 符合条件的便签和侧边架会淡到 30% 不透明度, 鼠标可直接操作后面的窗口. 松开后淡回原样并恢复鼠标交互; 避让不会移动, 隐藏或关闭窗口, 内容和编辑器状态保持不变. 淡出与淡回各约 200ms. 快速双击同一侧的修饰键 (左左或右右, 左右混按不算) 后会持续避让, 直到再次双击解除. 保持期间按住该键可临时恢复显示, 松开继续半透明. 可在 设置 > 快捷键 > 便签避让 中更换触发键. 正在编辑的展开便签和正在拖动/缩放的窗口保留显示, 失焦或操作结束后自动重新参与. 避让没有逐帧位置计算, 也不在主进程建立动画循环. macOS 沿用无需新增权限的修饰键状态轮询; Wayland 暂不支持全局触发.

应用启动后先显示主窗口, 空数据不会自动创建便签. 主窗口可以搜索, 新建, 打开和删除便签, 并按分组或多个 tags 的交集筛选列表. 每张便签可以设置分组, 添加手动 tag, 或复用已有的分组和 tags. 红色关闭按钮会直接将主窗口隐藏到系统 Tray, 不退出应用; 最小化按钮保留系统原生行为. 点击 Tray 图标可以重新打开主窗口. 便签右上角的关闭按钮只关闭窗口并保留内容, 之后可以从主窗口重新打开. 删除和云同步位于便签右下角的三点菜单中.

便签三点菜单中的 "仅保留在本机" 可以把便签设为 local only: 此后的修改不再上传云端, 云端和其他设备上的既有副本保持原样, 本地删除也不会同步; 主窗口列表会用 "仅本地" 徽标标记这类便签. 重新选择 "恢复云同步" 后会补传最新内容. 若与其他设备冲突, 在主窗口的 "设置 > 云同步 > 版本历史" 中对照并恢复所需版本.

同一数据目录下只允许运行一个实例, 再次启动只会唤起已有窗口. 从终端启动时 `Ctrl+C` 会走和托盘退出相同的收尾流程, 先保存便签再退出.

Markdown 编辑器会在光标所在行显示原始标记, 其他行直接显示实时排版效果. 在正文输入 `#tag` 会自动创建对应 tag, 并像 Obsidian 一样在编辑器中高亮; 从正文移除后会同步更新自动 tags. 任务列表始终显示可点击复选框并隐藏原始标记. 正文没有选区时, `Cmd/Ctrl+C/X` 会直接复制或剪切光标所在行. 首版 Emacs 光标操作包括 `Ctrl+A/E/B/F/P/N`, macOS 的 `Cmd` 快捷键保持系统原义.

### 图片

点击便签底栏的插图按钮, 直接粘贴截图或拖入图片文件. 图片随正文排版, 拖右下角等比缩放. 单击图片左半或右半可将光标放在图片前后. 只有右键点击图片或占位图并选择 "编辑 Markdown" 才会展开源码, 光标移出后恢复预览. `![240](images/....webp)` 表示宽度为 240 px, `![](...)` 恢复自然宽度, 均不超过正文宽度. 也可使用 `![说明|240](https://example.org/photo.webp)` 保留说明. 网络图片按地址直接加载, 不作为附件上传.

本地图片保存在应用数据目录的 `images/` 下. 粘贴或导入时按最终 WebP 文件的 SHA-256 去重, 不同便签也可共用同一份附件. 右键选择 "删除图片" 只移除当前这处引用, 可以撤销, 不影响其他引用.

主窗口顶部的 "图片管理" 可查看本机和云端占用, 按便签标题或图片摘要查找附件, 查看来源便签, 复制引用或导出. 可以在当前筛选范围清理未引用图片, 也可勾选后指定删除本机, 云端或两端副本. 手动删除跳过 7 天保护期, 无法撤销.

强制删除被引用的图片不会改动便签正文. 本机强删后不再自动下载. 如果同步服务器可用且仍有副本, 右键便签内的占位图选择 "重新下载图片", 也可在图片管理中右键选择 "恢复到本机". 强删云端仍被引用的图片会保留过期摘要, 相同内容不能重新上传, 不会删除其他设备的本地副本.

非 WebP 图片按质量 92 转换, 保留原始分辨率和透明通道, WebP 不重复压缩. 原文件上限 64 MiB, 转换后上限 16 MiB. 缩放只改 Markdown, 不修改附件. 双击用系统默认应用打开临时副本, 右键可复制原尺寸图片或另存为 WebP. 备份本地便签时请包含 `images/` 目录.

## 桌面安装包

electron-builder 会先从 `build/icon-source.svg` 生成各平台需要的图标, 再把 Vite 产物和 Electron 主进程代码封装为发布产物.

```shell
just dist
```

`just dist` 只构建当前运行平台的自身架构, 不做交叉打包; 其他平台由 CI 的独立 runner 负责. 产物统一写入 `release/`, 命名遵循 `<app>-<version>-<platform>-<arch>.<ext>`, 例如 `pinote-0.5.0-macos-aarch64.dmg`, `pinote-0.5.0-windows-x86_64.zip` 和 `pinote-0.5.0-linux-x86_64.tar.gz` (Linux 与 Windows 归档的顶层就是便携应用目录, 客户端整目录替换). 这些首版产物没有 Apple 公证或 Windows 代码签名, 安装时可能触发系统安全提示.

打包时由 `scripts/build-version.sh` / `scripts/build-version.ps1` 从 git 推导构建版本并经 `PROJECT_BUILD_VERSION` 注入, 因此界面显示的版本会带上 commit 后缀; 直接 `just dev` 或 `just build` 的开发构建显示 `dev-build`.

GitHub Actions 在 macOS (x86_64 与 aarch64), Windows (x86_64 与 aarch64), Linux (x86_64 与 aarch64) 的 runner 上分别执行测试与原生打包. 推送 `v*` tag 后会自动创建或更新 GitHub Release, 校验 tag 与 `package.json` 版本一致, 将 annotated tag 描述置于自动生成的变更列表之前, 并对全部归档生成 `SHA256SUMS`.

## 自动更新

安装版与便携版都会检查更新: 启动 5 秒后静默检查一次 (可在托盘菜单, 更新窗口或设置的 "关于" 页关闭), 也可以从托盘菜单, 应用菜单或状态栏主动检查. 下载走系统代理, 校验 `SHA256SUMS` 中的 SHA256 后按平台安装: Linux 在进程内替换自身目录后重启生效; Windows 与 macOS 会交接给脱离进程的替换脚本, 应用退出后再完成目录或 `.app` 替换并重新拉起.

```shell
just fake-dist
```

`just fake-dist` 复用 `just dist` 的打包路径, 但把版本固定为 `v0.0.0` 并在产物名末尾追加 `-fake`. 它使用独立的 `userData` 目录, 因此可以和正式应用同时运行, 用于端到端验证真实更新流程.

## 调试与日志

```shell
just debug
```

`just debug` 以项目内的 `target/pinote-debug/` 作为数据目录启动调试实例, 与日常数据隔离, 同时把日志级别提到最详细档. 日志文件默认位于数据目录的 `logs/pinote.log`, 按每日与单文件大小轮转并限制留存数量, 可用 `PINOTE_LOG_FILE` 与 `PINOTE_LOG_LEVEL` 覆盖. 设置中的 "记录详细日志" 可以临时打开调试级别, 排查完成后建议关闭. 避让启停和焦点切换以 `info` 记录; 逐窗口加入/退出及应用前台变化以 `debug` 记录, 鼠标逐帧移动不写日志.

## 自托管同步

同步服务使用 Rust, Axum 和 SQLite WAL. 服务提供 `/healthz` 和 `/readyz` 探针, 默认监听容器内的 `8787` 端口.

升级前请停止各端并备份整个数据目录. 服务端和所有设备需要一起升级. 首次 `/v2/sync` 握手会把服务端现有快照导入版本历史, 之后旧版同步请求返回 HTTP 426. 桌面端首次导入 `notes.json` 到 `notes.sqlite`, 旧文件不再更新. 不要交替使用新旧客户端.

同步按便签追加差量版本. 工作稿停笔 280 ms 后保存, 连续输入时每 2 秒尝试保存. 自动同步停笔 3 秒后触发, 连续修改最长等待 30 秒再发起. 同一便签在 5 分钟内连续产生的未发送检查点可合为一个, 不延迟正常上传. 已交给网络发送或已在历史列表展示的版本不会再合并掉. 服务端更换或回滚时先暂停, 确认地址与备份后可在云同步设置中重新合并. [同步安全性, 空间与验证](docs/sync-safety.md).

### 图片同步和容量

图片通过带鉴权的 `/v1/images/{digest}` 单独传输, 正文先同步, 图片失败时单独重试. 仅本地便签不上传附件. 云端清单与批量删除使用带鉴权的 `GET /v1/images` 和 `POST /v1/images`. 反向代理需允许 `HEAD`, `PUT`, `GET`, `POST` 和至少 32 MiB 请求体.

服务端通过 `--image-quota-mib 1024` 或环境变量 `PINOTE_IMAGE_QUOTA_MIB=1024` 设置图片总限额, 默认 1 GiB. 使用 Compose 时将环境变量传入服务容器. 启用 v2 后, 超额返回 HTTP 507, 不挤掉旧图, 设为 0 不接收新图. 限额不含正文, 索引和 WAL. SQLite 会复用释放的空间, 文件不会立即缩小.

客户端和服务端分别检查附件, 没有任何引用的图片保留 7 天后再次检查才清理. 归档便签和历史版本也算引用, 仅本地便签只保护本机的图片. 强删和旧版已轮换过期的附件不保证可恢复.

### Compose 快速部署

仓库根目录的 `compose.yml` 直接使用 GHCR 中的 `ghcr.io/azazo1/pinote-sync-server:latest` 镜像. 服务器只需 Docker Compose 和这一个文件, 不需要克隆仓库, 安装 Rust 或手工导入镜像.

GitHub Actions 在 `main` 分支通过检查后会发布 `latest` 及 commit SHA 标签. `v*` Git tag 还会发布完整版本号和主次版本号标签. CI 使用 cargo-zigbuild 在 amd64 runner 上交叉编译 amd64 和 arm64 服务端, 避免在 QEMU 中编译 Rust. 首次发布后, 仓库管理员需要在 GitHub Packages 的 package settings 中将该镜像设为 `Public`, 否则服务器需要先登录 GHCR.

在服务器新建部署目录并放入 `compose.yml`, 然后直接启动. Compose 会创建本地的 `data` 和 `secrets` 目录, 服务端会在首次启动时生成访问令牌.

```shell
docker compose up -d
docker compose exec sync-server cat /secrets/pinote-token
```

默认对外端口是 `8787`, 数据和令牌分别位于 `./data` 和 `./secrets/pinote-token`. 容器启动时会自动修正这两个挂载目录的权限, 随后以 UID `10001` 运行同步服务. 已有令牌不会被覆盖.

原有 Docker secret 部署仍然可用. 将 secret 挂载到 `/run/secrets/pinote_token`, 并通过 `--token-file /run/secrets/pinote_token` 或 `PINOTE_TOKEN_FILE` 指定路径即可. 服务端会直接读取已有 secret, 不会覆盖其内容.

如果需要改变端口, 数据路径, 令牌目录或镜像版本, 可在 Compose 项目目录中设置 `PINOTE_PORT`, `PINOTE_DATA_PATH`, `PINOTE_SECRETS_PATH` 或 `PINOTE_IMAGE_TAG`. 例如将 `PINOTE_IMAGE_TAG` 设为 `1.2.0` 可以固定部署版本, 避免跟随 `latest`.

检查容器状态, 日志和就绪探针.

```shell
docker compose ps
docker compose logs --tail=100 sync-server
curl --fail --show-error http://127.0.0.1:8787/readyz
```

如果设置了其他 `PINOTE_PORT`, `curl` 和桌面客户端地址也需要使用新的宿主机端口. 远程客户端不能填写 `127.0.0.1`, 应填写服务器局域网地址或 HTTPS 域名.

### 迁移与备份

迁移前先停止服务, 避免在 SQLite WAL 写入期间复制文件. 数据归档包含访问令牌, 应通过加密通道传输并限制读取权限.

```shell
docker compose down
sudo tar -czf pinote-sync-data.tar.gz compose.yml data secrets
sudo chown "$(id -u):$(id -g)" pinote-sync-data.tar.gz
chmod 600 pinote-sync-data.tar.gz
```

在目标服务器解压数据后直接启动. 新服务器会自动从 GHCR 拉取镜像.

```shell
sudo tar -xzf pinote-sync-data.tar.gz
sudo chown "$(id -u):$(id -g)" compose.yml
docker compose up -d
```

容器会在启动时修正恢复目录的权限. 确认新服务器就绪后再删除旧服务器的数据. `docker compose down` 不会删除 `./data` 或 `./secrets`, 只有手动删除部署目录才会删除同步数据库和访问令牌.

### 更新与令牌轮换

使用 `latest` 时, 拉取 GHCR 中的新镜像并重建容器.

```shell
docker compose pull
docker compose up -d
```

删除旧令牌并重启服务即可生成新令牌, 随后需要在每台桌面客户端中填写新令牌.

```shell
docker compose exec sync-server rm /secrets/pinote-token
docker compose restart sync-server
docker compose exec sync-server cat /secrets/pinote-token
```

令牌文件只能包含令牌本身, 不要写成 `KEY=value`. 不要提交本地环境变量文件, `data` 或 `secrets` 目录. 公网部署必须在服务前配置 HTTPS 反向代理和防火墙, 不应直接暴露明文 HTTP.

### 本地容器构建

需要从当前源码构建镜像时, 将 `compose.local.yml` 作为覆盖文件加载. 该文件会将 GHCR 镜像替换为本地构建的 `pinote-sync-server:local`.

```shell
docker compose -f compose.yml -f compose.local.yml up -d --build
```

### 从源码直接运行

不使用容器时可以通过 `just` 启动服务.

```shell
just sync-server --host 0.0.0.0 --port 8787 --data-dir ./data
```

服务会自动创建 `./data` 并将首次生成的令牌写入 `./data/pinote-token`. 如需使用已有令牌文件, 可额外传入 `--token-file`. 从便签三点菜单或主窗口打开云同步, 填写服务地址和相同令牌即可连接.

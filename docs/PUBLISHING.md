# GitHub 发布检查清单

## 本机验证

在仓库根目录使用 Node.js 22 或更高版本，确认系统可以运行 `zip` 和 `unzip`。

```bash
npm run check
npm test
npm run package
git diff --check
```

解压 `dist/` 下的扩展 ZIP，确认 `manifest.json` 和 `package-files.json` 均位于最外层。使用该目录加载未打包扩展，避免只验证源码目录。

| 检查项 | 预期行为 |
| --- | --- |
| 首次绑定、改绑、解绑 | 核对当前飞书账号。改绑停用原定时，解绑清除本地账号和歌曲，保留选定时间。 |
| 手动同步前切换网易云 | 不读取新账号的播放记录，不写入飞书。刷新并确认后才可继续。 |
| 正常提交、相同歌曲、空历史 | 手动能再次提交，自动任务跳过相同签名，空记录保持原签名。 |
| 接口报错、超时、响应格式改变 | 明确拒绝时报告失败。无法确认提交时提示核对，停止本次自动重试。 |
| 网易云临时受限、掉线、恢复 | 临时受限保留缓存。确认掉线后显示角标，同一账号重新登录后仅补跑当天漏掉的任务。 |
| 飞书离线 | 可关闭每日同步，不能重新开启或手动写入。 |
| 本地时间、休眠、重启 | 按本地日历排程，保护已到期的闹钟，重叠事件不会重复提交。 |
| 工作日、调休和暂停 | 确认恢复时刻和下一有效时段，暂停期内不补写。 |
| 多时段与超龄过滤 | 同日多个时段按先后触发，旧重试不跨时段，时间未知时按过滤设置处理。 |
| 自定义模板 | 检查格式预览、恢复默认、无效占位符和跨页面编辑冲突。 |
| 弹窗与选项 | 常规绑定状态 460 × 250 像素。检查长昵称、封面回退、键盘焦点、可选通知和本机记录清空。 |
| 版本提醒 | 模拟新旧正式版、预发布、离线和限流。核对蓝色角标的优先级、手动检查与关闭自动检查。 |
| 安装包更新 | 在独立的测试目录和浏览器个人资料中测试授权、定位原目录、更新与重载。核对设置保留、忘记目录和下载权限，确认选错目录、文件有改动、摘要不符或新增权限时不会覆盖。 |

## 发布材料

- [ ] 核对 `manifest.json`、`package.json`、更新日志和 Git 标签的版本一致。
- [ ] 检查权限及隐私说明，确认安装包内只有扩展运行文件、文件摘要清单、许可证、版权声明、商标声明和隐私说明。
- [ ] 确保文档和截图使用示例数据，不含真实账号、Cookie、请求头、密钥或个人配置。
- [ ] 确认待发布提交的 GitHub Actions 检查通过。每次推送和拉取请求都会生成保留 14 天的构建产物。

## 创建 Release

在确认发布的提交上创建对应标签，例如 `v3.3.0`。从同一提交的 Actions 构建产物中取出扩展 ZIP 和对应的 `.sha256`，在本地核对摘要。macOS 可以使用以下命令。

```bash
cd dist
shasum -a 256 -c *.zip.sha256
```

将 `netease-feishu-signature.zip` 和 `netease-feishu-signature.zip.sha256` 附到 Release，保留对应源码下载。**保持这两个文件名不变**，版本号写在 Git 标签和发布标题中。README 的「下载最新版」依赖 [GitHub 最新版附件直链](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)。

将正式版标记为 Latest 后，从 [README 下载地址](https://github.com/IceyOrange/netease-feishu-signature/releases/latest/download/netease-feishu-signature.zip) 下载并核对校验值和根目录的 `manifest.json` 版本。确认 [GitHub API](https://api.github.com/repos/IceyOrange/netease-feishu-signature/releases/latest) 返回的 ZIP 附件 `digest` 与本地 SHA-256 一致。扩展内安装依赖这个字段，请勿重新压缩构建出的 ZIP。

说明中包含更新摘要、安装与升级步骤和真实平台验证范围。工作流不会自动合并、创建标签或发布 Release。

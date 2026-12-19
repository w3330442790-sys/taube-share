# Taube 笔记分享 1.0.0

## 通过 BRAT 安装和更新

1. 在 Obsidian 第三方插件市场安装并启用 BRAT。
2. 在 BRAT 设置中点击 Add beta plugin，添加 `w3330442790-sys/taube-markdown-tool`，已安装的用户可跳过此步。
3. 再次点击 Add beta plugin，添加 `w3330442790-sys/taube-share`，选择 Latest，安装并启用。
4. 后续可用 BRAT 的 Check for updates 检查更新，或在 BRAT 设置中开启启动时检查。

## 手动安装

发送方和接收方都需要在同一笔记库中启用 [Taube Markdown Tool](https://github.com/w3330442790-sys/taube-markdown-tool) 和本插件。适配版本为 2.5.32，使用了它的内部批注接口。Obsidian 版本需至少为 1.8.7。

从 [最新 Release](https://github.com/w3330442790-sys/taube-share/releases/latest) 下载 main.js 和 manifest.json。关闭 Obsidian，把两个文件放到笔记库的 `.obsidian/plugins/taube-share/` 下。重新打开 Obsidian，在「设置 → 第三方插件」启用「Taube 笔记分享」。

## 发给同学

1. 打开笔记，点击右上角菜单，选择「分享笔记与批注」。也可以在编辑模式下从命令面板运行「分享当前笔记（含侧栏批注）」。
2. 核对批注和图片数量，查看未打包的嵌入内容。点击「保存分享包」。
3. 用系统文件管理器打开笔记库的 Taube 分享/发件箱，把 .taubeshare 文件发给对方。分享包是未加密的独立快照。更新笔记后需要重新导出。

## 收到后阅读

1. 先下载 .taubeshare 文件。在 Obsidian 命令面板搜索「导入分享包」，选择下载的文件。
2. 核对标题与数量，确认来源可信后点击「导入并阅读」。插件会在 Taube 分享/收到的笔记 下新建文件夹，打开正文和 Taube 原生批注侧栏。再次导入会生成另一份副本。
3. 若看不到高亮，在 Taube Markdown Tool 中开启高亮显示，并切换至实时预览。手机上可展开右侧栏查看批注。无法确定原文位置的批注会保留为待定位。

## 范围

包含当前 Markdown 正文、对应的批注与标记，以及常用 Wiki 和 Markdown 语法直接嵌入的本地 PNG、JPEG、GIF、WebP、BMP、AVIF 图片。远程图片保留链接。其他笔记、PDF、思维导图、主题和字体需另行提供。复杂的嵌入语法可能需要手动补图。

分享操作参考 [Share Note](https://github.com/alangrainger/share-note) 的单篇笔记分享体验。本插件独立实现本地文件交换，无需托管服务。

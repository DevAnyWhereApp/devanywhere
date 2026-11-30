# runtime/ — 随包分发的 Node 运行时（构建期填充）

本目录在发布构建期由发布 CI 从 nodejs.org 拉取钉版 Node（只取 `bin/node` 一个文件）填充，**不随 git 分发**（内容被 .gitignore 忽略，本 README 除外）。

这个占位文件的存在理由：`desktop/src-tauri/tauri.conf.json` 的 `bundle.resources` 引用 `../runtime`，tauri-build 在构建期校验路径存在——空目录+本文件让 fresh clone 后的 `cargo check` 直接可用，无需先跑发布链。

本地构建完整安装包请走发布 CI（见根 README 的 Releases 说明）。

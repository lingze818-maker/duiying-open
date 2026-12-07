# 对影桌面壳

可选。窗口打开本机会话服务（端口见 `session/config.example.yaml`）。不随服务自动启动。

## 前置

- Node.js 18+（装前端依赖）
- Rust 工具链（stable），用 [rustup](https://rustup.rs/) 安装；Windows 还需要 MSVC 构建工具与 WebView2（Win10/11 一般自带）
- Tauri CLI v2：`cargo install tauri-cli --version "^2"`
- 桌面壳的可执行文件由本机构建，**不提交** `node_modules/` 与 `src-tauri/target/`

仓库的 CI 不构建桌面壳（要装整套 Rust/Tauri，成本高于收益）；能不能打开窗口以本机实际构建为准。

## 启动

设置 `DUIYING_ROOT` 为 `session/` 目录（里面有 `server.py`）。没有这个变量时，壳会从可执行文件往上找 `server.py`。

图标没有放进仓库。打包前用自己的 512 像素图片生成 `src-tauri/icons/`。

```bash
cd session/desktop
npm install
npm run dev
```

`npm run build` 产出安装包；构建产物留在本地即可，不要提交。

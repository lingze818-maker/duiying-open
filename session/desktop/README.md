# 对影桌面壳

可选。窗口打开本机会话服务（默认端口 8765）。不随服务自动启动。

设置 `DUIYING_ROOT` 为 `session/` 目录（里面有 `server.py`）。没有这个变量时，壳会从可执行文件往上找 `server.py`。

图标没有放进仓库。打包前用自己的 512 像素图片生成 `src-tauri/icons/`。

```bash
cd session/desktop
npm install
npm run dev
```

需要本机已安装 Node、Rust 和 Tauri CLI。

# ComfyUI Web Platform

一个现代化的 ComfyUI 工作流管理和图像生成平台。

## 项目目标

为局域网或个人服务器提供统一的 ComfyUI 管理界面，无需直接访问底层 ComfyUI 服务。

## 当前功能

- 连接 ComfyUI API（通过前端代理解决跨域）
- 查看系统状态、队列、历史记录
- 导入/导出/删除工作流
- 从历史记录导入工作流
- 执行工作流并修改常见参数
- 上传输入图片
- 本地工作流文件浏览（通过独立 file server）
- 基础登录认证与用户管理

## 本地私有配置与开源边界

本项目支持“代码公开、实例配置私有”的用法。

### 建议公开的内容
- 源代码
- 文档
- 示例配置

### 不建议公开的内容
- `users.private.json`
- `.env`
- `logs/`
- `dist/`
- 私有内网地址、域名、共享目录路径

## 配置方式

复制示例配置：

```bash
cp .env.example .env
```

按需修改：

- `VITE_PORT`: Web 端口
- `VITE_COMFYUI_API_BASE`: ComfyUI API 地址
- `VITE_ALLOWED_HOSTS`: 允许访问的 Host，逗号分隔
- `FILE_SERVER_PORT`: 本地工作流文件服务端口
- `WORKFLOWS_DIR`: 工作流目录
- `USERS_FILE`: 用户文件路径（默认 `users.private.json`）

> 如果没有 `users.private.json`，认证插件会在首次启动时自动创建默认管理员账号。

## 开发启动

```bash
npm install
npm run dev
```

默认端口：`30001`

## 文件服务启动

```bash
node file-server.cjs
```

默认端口：`30002`

## 部署说明

当前项目保留了兼容已有本地部署的默认值，因此在不设置环境变量时，仍会尽量按现有环境工作。

如果要开源，建议：

1. 提交 `.env.example`
2. 忽略 `.env` 和 `users.private.json`
3. 将你自己的内网地址改为本地 `.env`
4. 用 README 说明依赖和配置项


## 本地实例配置（推荐）

仓库中只提交 `.env.example`，本机真实部署值放在 `.env`：

```bash
cp .env.example .env
```

当前项目已经支持这种模式：

- GitHub: 提交代码、README、`.env.example`、`users.example.json`
- 本地机器: 保留 `.env`、`users.private.json`

推荐把这些真实值只留在 `.env`：

- 你的 ComfyUI 内网地址
- 你的 allowed hosts / 域名
- 你的 workflow 挂载目录
- 你的实例路径

## 开源前检查清单

- [ ] `users.private.json` 未提交
- [ ] `.env` 未提交
- [ ] `logs/` 未提交
- [ ] `dist/` 未提交
- [ ] README 中没有泄露不想公开的内网信息
- [ ] 示例配置使用通用默认值

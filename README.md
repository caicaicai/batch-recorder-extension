# Batch Recorder for QA

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Extension-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Chrome Extension">
  <img src="https://img.shields.io/badge/Manifest-V3-00C853?style=for-the-badge" alt="Manifest V3">
  <img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="License">
</p>

一个强大的 Chrome 扩展，用于录制浏览器的网络请求（XHR/Fetch），并支持使用模板数据进行批量回放。非常适合 QA 测试、API 压力测试和自动化场景。

## ✨ 功能特性

- 🎬 **一键录制** - 自动捕获页面中的所有 XHR/Fetch 请求
- 🔄 **批量回放** - 使用多组数据批量执行录制的请求
- 📝 **模板变量** - 支持 `{{变量名}}` 语法进行动态替换
- 🔗 **链式引用** - 可引用前序请求的响应数据 `{{steps.0.response.bodyJson.id}}`
- ⚡ **并发控制** - 支持设置并发数和请求间隔
- 💾 **会话管理** - 多个录制会话的保存、导入、导出
- 🎨 **现代 UI** - 美观的暗色主题管理界面

## 📦 安装

### 开发者模式安装

1. 下载或克隆本仓库到本地：
   ```bash
   git clone https://github.com/YOUR_USERNAME/batch-recorder-extension.git
   ```

2. 打开 Chrome 浏览器，访问 `chrome://extensions/`

3. 开启右上角的「开发者模式」

4. 点击「加载已解压的扩展程序」

5. 选择本项目的根目录

## 🚀 使用指南

### 1. 录制请求

1. 打开需要录制的网页
2. 点击扩展图标，点击「开始录制」
3. 在页面上进行正常操作（Chrome 会提示调试器已附加）
4. 操作完成后，点击「结束录制」

### 2. 查看和编辑步骤

1. 点击「打开管理页」进入管理界面
2. 左侧 **RECORDINGS** 面板显示所有录制会话
3. 右侧 **STEPS** 面板显示当前会话的所有请求步骤
4. 点击任意步骤可以编辑请求的 URL、Method、Body、Headers

### 3. 准备模板数据

在 **TEMPLATE** 面板中，可以通过两种方式添加数据：

**表单模式：**
- 添加字段并填写值
- 支持多条数据的添加和切换

**JSON 编辑模式：**
```json
[
  {"name": "活动A", "channel": "wx", "startTime": "2025-12-12 10:00:00"},
  {"name": "活动B", "channel": "app", "startTime": "2025-12-12 11:00:00"}
]
```

### 4. 使用模板变量

在请求的 URL 或 Body 中使用 `{{变量名}}` 语法：

```json
{
  "activityName": "{{name}}",
  "channel": "{{channel}}",
  "startTime": "{{startTime}}"
}
```

#### 引用前序响应

使用 `{{steps.索引.response.bodyJson.字段}}` 引用之前步骤的响应：

```json
{
  "parentId": "{{steps.0.response.bodyJson.id}}"
}
```

### 5. 批量回放

1. 设置并发数和请求延迟
2. 点击「开始回放」
3. 查看 LOG 区域的执行结果
4. 如需停止，点击「停止」按钮

## 📁 项目结构

```
batch-recorder-extension/
├── manifest.json          # 扩展配置文件
├── src/
│   ├── background.js      # Service Worker 后台脚本
│   ├── contentScript.js   # 内容脚本（负责请求执行）
│   ├── popup.html         # 弹出窗口 HTML
│   ├── popup.js           # 弹出窗口脚本
│   ├── options.html       # 管理页面 HTML
│   └── options.js         # 管理页面脚本
└── README.md
```

## 🛠️ 技术栈

- **Chrome Extension Manifest V3**
- **Chrome Debugger API** - 用于捕获网络请求
- **Chrome Storage API** - 用于持久化数据
- **原生 JavaScript** - 无框架依赖

## ⚠️ 注意事项

1. **调试器冲突**：录制时会使用 Chrome Debugger API。如果页面已打开 DevTools 或被其他扩展占用 debugger，可能会导致录制失败。

2. **页面限制**：无法在 `chrome://`、`edge://`、`chrome-extension://` 等系统页面上录制。

3. **请求过滤**：默认只录制 XHR 和 Fetch 请求，自动忽略图片、脚本等资源请求，并过滤 OPTIONS 预检请求。

4. **数据存储**：录制数据存储在浏览器本地，最多保留 50 个会话。

## 🤝 贡献

欢迎提交 Issue 和 Pull Request！

1. Fork 本仓库
2. 创建特性分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送到分支 (`git push origin feature/AmazingFeature`)
5. 开启 Pull Request

## 📄 License

本项目基于 MIT 协议开源 - 查看 [LICENSE](LICENSE) 文件了解详情。

## 🙏 致谢

感谢所有为这个项目做出贡献的开发者！

---

<p align="center">
  如果这个项目对你有帮助，请给一个 ⭐ Star 支持一下！
</p>


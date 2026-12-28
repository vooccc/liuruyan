# 柳如烟 (Ruyan AI)

> **有灵魂、有记忆、能干活的私人 AI 团队，跑在你自己的电脑上。**

柳如烟是一款本地优先的多角色 AI 桌面应用。你可以和熟悉的角色聊下去，也可以把几位角色请进议事厅，围绕同一个问题讨论。角色能记住重要的约定和项目进展；在你授权后，还能读文件、改代码、操作电脑。

[下载 Windows 安装包](https://github.com/vooccc/liuruyan/releases/latest) · [查看各版更新](https://github.com/vooccc/liuruyan/releases) · [看界面截图](#界面一览)

<!-- 徽章行：静态徽章（私有仓库也能正常显示），不需要可整行删除。
     仓库公开且发布 Release 后，可换回动态徽章：
     [![Release](https://img.shields.io/github/v/release/vooccc/liuruyan?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC)](https://github.com/vooccc/liuruyan/releases/latest)
     [![Stars](https://img.shields.io/github/stars/vooccc/liuruyan?style=flat&label=Stars)](https://github.com/vooccc/liuruyan/stargazers) -->
![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2-blue?logo=tauri)
![Frontend](https://img.shields.io/badge/Frontend-React_18_%7C_TypeScript-61dafb?logo=react)
![Backend](https://img.shields.io/badge/Backend-Python_Harness-yellow?logo=python)
![Protocol](https://img.shields.io/badge/Protocol-MCP_%7C_Skills_%7C_ACP-purple)
![Platform](https://img.shields.io/badge/Platform-Windows_10_%7C_11-lightgrey?logo=windows)
[![Release](https://img.shields.io/badge/Release-Download-brightgreen?logo=github)](https://github.com/vooccc/liuruyan/releases/latest)
![License](https://img.shields.io/badge/License-Apache_2.0-blue)

[加入 QQ 群](https://qm.qq.com/q/K4vJX8Eaci) · [交流与反馈](#community) · [反馈问题](https://github.com/vooccc/liuruyan/issues/new?template=bug.yml) · [功能建议](https://github.com/vooccc/liuruyan/issues/new?template=feature.yml)

---

## 目录

- [柳如烟适合谁](#柳如烟适合谁)
- [核心特性](#核心特性)
- [界面一览](#界面一览)
- [快速开始](#快速开始)
- [常见问题](#常见问题)
- [交流与反馈](#community)
- [友情链接](#友情链接)
- [参与贡献](#参与贡献)
- [开源许可证与角色资产保护声明](#开源许可证与角色资产保护声明)

---

## 柳如烟适合谁

- 希望 AI 记得自己的偏好、延续上次对话的人
- 想听几位不同性格的角色一起出主意、互相补充的人
- 开发者与效率玩家：让 AI 接上工具，真正替你查资料、写代码、操作电脑
- 在意隐私，希望对话、记忆、角色全部保存在自己电脑里的人

## 核心特性

### 🎭 有灵魂的角色

每个角色由「性格基因 + 动态心智」构成，而不是一段简单的人设 prompt。内置多位风格各异的角色模板，也支持完全自定义。

- 性格基因（GENOME）决定角色底色，动态心智随你们的相处不断演化
- 角色会自主撰写情绪反思日记，记录关系的变化
- 头像、语气、称呼、关系边界都可以按你的喜好调整

### 🧠 记得你的长期记忆

- 聊天中的重要内容会自动沉淀为长期记忆、日记与反思，跨会话持续生效
- 全部以本地 Markdown / JSON 存储，随时可以查看、修改、备份
- 社交图谱会记录角色之间、角色与你之间的关系变化与重要事件

### 👥 多角色协作与圆桌

- 让多个角色同席讨论一个问题：观点碰撞、互相补充，你随时可以插话
- 支持协作聊天与专家咨询（Consult）两种协作形态
- 遇到复杂任务，可以请多位专家分别查证，再在同一轮对话里汇总结果

### 🛠 真正能干活

- **四维能力工坊**：为每个角色按需插拔 Skills 技能包、MCP 服务、内置 Python 工具与外部 ACP 智能体，避免全量注入
- **计算机使用**：授权后角色可以直接操作你的桌面应用，完成真实操作
- **任务进度**：复杂任务自动拆解为任务清单，在对话流里实时查看进度
- **IDE 联动**：通过 VS Code 扩展跳转到文件、审阅代码差异、查看诊断信息
- **多端触达**：微信 / 飞书 / 钉钉 / Matrix 机器人，出门在外也能远程派活、接收结果
- **语音**：内置 TTS 语音合成与语音输入

### 🏠 本地优先，数据主权归你

- 对话、记忆和角色配置保存在本机，方便查看和备份
- 你可以选择本地模型或在线服务。使用在线服务时，请留意发送给服务商的内容，详见[常见问题](#常见问题)

<!-- 加截图：在 GitHub 网页上编辑本文件时，直接把图片拖进正文即可自动上传并插入链接；图片顺序 = 它们在文中的先后位置。也可把 png 放进 docs/assets/ 后写 ![说明](docs/assets/xxx.png) -->

## 界面一览

### 主聊天 —— 思考链、工具调用、任务进度实时可见
<img width="1430" height="1018" alt="image" src="https://github.com/user-attachments/assets/102c04aa-d761-4a0a-bb4c-d93325611a41" />

### 圆桌协作 —— 多角色同席讨论、观点碰撞
<img width="1375" height="1018" alt="image" src="https://github.com/user-attachments/assets/ff712583-f04a-40d4-bb34-18afb6474a79" />

### 角色工坊 —— 自定义角色的心魂与能力装备
<img width="1375" height="1018" alt="image" src="https://github.com/user-attachments/assets/d7498c61-5957-4674-ad03-6676196d70c7" />

### 任务进度 —— 复杂任务自动拆解、实时跟踪
<img width="1430" height="1018" alt="a3e51a7b-6209-46c4-a41e-a3a3e18701e0" src="https://github.com/user-attachments/assets/fd586e90-6c49-4a02-8d56-adcc678f47d6" />


## 快速开始

### 方式一：下载安装包（推荐）

1. 打开[最新发布页](https://github.com/vooccc/liuruyan/releases/latest)，在 **Assets** 中下载以 `x64-setup.exe` 结尾的 Windows 安装程序。`Source code (zip)` 和 `Source code (tar.gz)` 是源码，不是免安装版。
2. 安装后打开设置，选择模型服务商并按需填写 API Key，或配置本地模型。
3. 选一个角色，开始对话。

**如何查看更新？** 在 [Releases](https://github.com/vooccc/liuruyan/releases) 按版本查看。自 v2.0.35 起，检测到新版后，把鼠标移到左上角的版本按钮上即可预览更新，点击可打开更新窗口。升级后可在「设置 → 版本更新 → 近期更新」回看。

### 方式二：从源码运行

请先准备 Git、Python 3.11+、Node.js 18+（推荐 20，含 npm）、Rust 稳定版和 Tauri 桌面构建环境。

**Windows 一键启动（推荐）：**

```powershell
git clone https://github.com/vooccc/liuruyan.git
cd liuruyan
.\启动.bat
```

首次运行会自动检查并安装缺少的依赖，再同时启动后端和 Tauri 开发窗口（使用独立端口 `8002`、独立数据目录 `~/.liuruyan-dev` 与独立进程名 `liuruyan-agent-dev.exe`，与正式安装版互不冲突）。脚本启动前会释放旧的开发进程和开发端口，运行前请先保存工作。

**手动分终端启动（macOS / Linux / Windows 通用）：**

```bash
git clone https://github.com/vooccc/liuruyan.git
cd liuruyan

# 终端 1：在项目根目录启动后端（默认监听 127.0.0.1:8001）
python -m venv backend/venv
source backend/venv/bin/activate   # Windows 使用 backend\venv\Scripts\activate
pip install -r backend/requirements.txt
python -m backend.main

# 终端 2：启动 Tauri 桌面端开发窗口
cd frontend
npm install
npm run tauri:dev
```

## 常见问题

**需要付费吗？**
柳如烟本身免费开源。模型调用使用你自己的 API Key，费用取决于你选择的模型服务商。

**我的数据会上传吗？**
本地保存不等于完全离线。调用在线模型时，本轮消息、相关历史和记忆，以及交给模型处理的附件或工具结果，可能会发给你配置的服务商。联网搜索、外部工具和消息渠道也会与对应服务通信。处理敏感资料前，请先核对所选模型和启用的工具。

**不会编程能用吗？**
可以。下载安装包、填一个 API Key 就能开始使用；「从源码运行」仅面向开发者。

**支持 macOS / Linux 吗？**
桌面端基于 Tauri v2，源码可跨平台构建；目前官方安装包优先支持 Windows。

**和网页版 AI 聊天有什么区别？**
角色与记忆保存在本地、长期生效；多个角色可以协作讨论；接上工具后她们能真正操作你的电脑完成任务，而不只是聊天。

<a name="community"></a>

## 交流与反馈

你和柳如烟一起做过什么？无论是一个好用的小技巧，还是让你卡住的那一步，都欢迎来聊聊。

**[加入柳如烟 QQ 交流群](https://qm.qq.com/q/K4vJX8Eaci)** · 群号 `607362188`，也可以用 QQ 扫码加入。

<img src="frontend/src/assets/community/qq.png" width="200" alt="柳如烟 QQ 群 607362188 加群二维码">

不加群也可以直接[反馈问题](https://github.com/vooccc/liuruyan/issues/new?template=bug.yml)、[提出功能建议](https://github.com/vooccc/liuruyan/issues/new?template=feature.yml)或[查看已有反馈](https://github.com/vooccc/liuruyan/issues)。提交内容会公开，请勿附上密钥、私人对话或个人信息。

<details>
<summary>开发者微信公众号 · 赛博合伙人</summary>

用微信扫一扫，或在公众号里搜索「赛博合伙人」。

<img src="frontend/src/assets/community/wechat.png" width="200" alt="赛博合伙人微信公众号二维码">

</details>

## 友情链接

感谢 [LINUX DO](https://linux.do/) 社区支持

## 参与贡献

欢迎提交 Issue 与 Pull Request！在参与贡献前，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。为了保障开源项目的长期健康与产权清晰，首次提交 PR 时请签署 [CLA 个人贡献者许可协议](CLA.md)（GitHub Bot 会自动在 PR 评论区引导一键签署）。

## 开源许可证与角色资产保护声明

本项目采用 **双轨授权模式**：

1. **核心工程代码**（Tauri 桌面端底座、Worker 调度运行时、能力工坊 Ability Hub、本地记忆与反思系统等）：基于 [Apache License 2.0](LICENSE) 开源。商业友好，允许自由修改、衍生开发与商用，请保留原作者版权与商标声明。
2. **官方角色与人设资产**（`agents/` 目录下由官方提供的角色人设文件、Prompt 架构、原创文案、官方立绘与头像）：采用 [CC BY-NC-ND 4.0（知识共享 署名-非商业性使用-禁止演绎）](https://creativecommons.org/licenses/by-nc-nd/4.0/deed.zh-hans) 保护。允许个人非商业性体验与学习交流，**严禁未经授权用于商业营利、换皮倒卖或打包收费**。

> 💡 **自由拓展**：开发者可自由基于本项目创建属于自己的新角色，并自由决定新角色的授权许可。

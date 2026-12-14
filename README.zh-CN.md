# pi-gpt-6.3-astra-support

**Author: Eric Yu**<br>
**Date: 2026-12-14**

[English](./README.md)

为 Pi 增加独立的持久推理开关，面向 GPT-6.3 Astra。插件使用 OpenAI Responses API 的请求格式，不靠提示词模拟，也不占用 `/thinking` 档位。

**生效条件：所选模型必须支持持久推理，并且你需要使用 OpenAI 官方 Responses API，或完整支持相同持久推理参数格式的第三方端点（EP）。** 仅标注“兼容 OpenAI”不代表支持这项功能。只提供 Chat Completions 的端点无法启用持久推理。

## 端点需要支持什么

在 Pi 中使用 `openai-responses`，或能生成相同无状态流式请求的适配器。端点需要在 `POST /v1/responses` 中接受以下字段、支持服务端托管的 `clock` 工具，并通过响应流返回计时项。下面是**请求片段**，不需要复制到 Pi 配置文件中：

```json
{
  "stream": true,
  "store": false,
  "include": ["reasoning.encrypted_content"],
  "reasoning": { "experimental": { "persistent": { "deadline": "24h" } } },
  "tools": [{ "type": "clock" }]
}
```

插件不读取 `models.json`，不探测端点，也不按模型名设置白名单。无需在模型列表里另开插件开关。可以使用模型别名，前提是端点将请求转发给支持持久推理的模型，并保留相关请求和响应字段。

## 安装

从 GitHub Releases 下载 ZIP 或 TGZ，解压到固定位置，进入包含 `package.json` 的目录，执行：

```sh
pi install "$PWD"
```

Pi 直接从该目录加载插件，请保留解压后的目录。无需编译或运行 `npm install`。如需卸载，在同一目录执行 `pi remove "$PWD"`。

## 使用

用已配置的服务商和模型启动 Pi：

```sh
pi --model openai/gpt-6.3-astra
```

可将 `openai/gpt-6.3-astra` 替换为自己的服务商和模型 ID。进入 Pi 后，在发送任务前执行 `/persistent on`；也可以在上述启动命令末尾加上 `--persistent`。

- `/persistent on`：从下一次请求开始申请持久推理，可能增加耗时和费用。
- `/persistent status`：查看本地开关和服务端返回的 UTC 截止时间。
- `/persistent off`：恢复 Pi 的正常行为。插件不会更改 `/thinking` 的选择。
- `/persistent`：切换开关。请先等当前任务结束，或按 Esc 中止。

持久推理默认关闭。切换模型、服务商、会话或分支，以及重载 Pi 后，需重新开启持久推理，不用重新安装插件。

## 怎么判断是否生效

- **`24h 待确认`**：仅表示本地开关已打开。底栏显示的 UTC 截止时间取自服务端返回的 `reasoning_deadline`，不是本地倒计时。
- **API 报错**：若上游拒绝模型、工具或参数，Pi 会显示上游错误。插件不会用本地兼容性提示替换它，也不会自动改用固定思考档位重发。
- **`未确认`**：首个响应已结束，但没有收到截止时间。即使返回 HTTP 200，网关也可能忽略相关字段。非交互模式下警告写入 stderr。
- **请求格式不同**：插件保留原请求、提示并关闭开关，不会将 Chat Completions 转换为 Responses。Pi 仍可能发送普通请求。

## 工具调用和限制

插件保留 Pi 原有工具，去掉冲突的固定 `reasoning.effort`、Pi 在 `input` 中生成的固定档位更新及不兼容的 `truncation`。工具执行后，插件按原顺序补回 `reasoning_deadline`、`current_time_reminder`、`clock_call`、`clock_call_output`，与加密推理项、消息 `phase` 和工具调用一起回传。时钟由服务端运行，回传工具结果不会主动续期。

`24h` 是时间窗口，不是最低运行时长。插件不启动后台任务、不修改网络超时、不自动续期。收到原因为 `reasoning_deadline_exceeded` 的 `response.incomplete` 时会关闭开关。回放状态仅保存在内存中；重载 Pi、恢复会话或压缩上下文移除历史消息后，不能保证延续原截止时间。插件不处理已存储响应链、Conversations 或后台轮询。

## 参与贡献

请先 Fork 仓库，在自己的分支上修改，运行 `npm run check`，再向 `main` 提交 Pull Request。请在 PR 中说明改动和测试方式，维护者审核后合并。

## 开发

测试基线为 Node.js 22.19+ 和 Pi 1.10.0，无额外运行时依赖。以下命令在源码仓库中执行，不适用于精简的安装包。

```sh
npm ci --ignore-scripts
npm run check
npm pack --dry-run --ignore-scripts
```

测试在隔离环境中运行真实的 Pi CLI，连接临时本地模拟服务，无需真实密钥或线上端点。正式使用前，请在获授权的实际端点上验证截止时间延续、新用户回合、取消、耗时和费用。不得在仓库中提交真实凭据、端点地址或个人配置，测试数据也不例外。

## 许可证

[MIT 许可证](./LICENSE) · Copyright (c) 2026 Eric Yu.

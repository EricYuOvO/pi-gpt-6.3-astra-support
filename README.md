# pi-gpt-6.3-astra-support

给 Pi 的 `gpt-6.3-astra` 增加独立的持久推理开关。按 [OpenAI Persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning) 的公开 **Responses API** 协议实现，不改 Pi 核心，不用提示词模拟，不占用 `minimal` 或 `max`。

**私有开发版，尚未发布。** 测试基线：Node.js 22.19+、Pi 1.10.0。自动化测试使用本地模拟服务，不能证明某个实际端点支持这个实验功能。

## 试用

在本仓库目录运行，无需安装开发依赖：

```sh
pi -e "$PWD" --model openai/gpt-6.3-astra
```

也可以把 `openai` 换成自己的 provider 名。要求当前模型的 API 为 `openai-responses`，且上游支持 `/v1/responses`、持久推理、托管 `clock` 和流式响应。只支持 Chat Completions 的端点不能通过改一个模型映射获得这些能力。插件不会修改 `models.json`、读取密钥或切换端点。

在 Pi 中输入：

- `/persistent on`：从下一次请求开始使用持久推理，可能增加耗时和费用。
- `/persistent status`：查看本地开关及服务端返回的 UTC 截止时间。
- `/persistent off`：恢复 Pi 原有思考档位。插件不修改 `/thinking` 的选择。
- `/persistent`：切换开关。请先等当前任务结束，或按 Esc 中止。

也可在启动时开启：

```sh
pi -e "$PWD" --model openai/gpt-6.3-astra --persistent
```

默认关闭。开关只在当前运行的会话、模型和 provider 有效；换模型、换 provider、切换会话分支或重载后需要重新开启。若想让 Pi 每次都加载插件，在仓库目录执行 `pi install "$PWD"`，卸载用 `pi remove "$PWD"`。加载不等于开启。

## 怎么判断生效

底栏的 `24h 待确认` 只表示本地已开启。收到 `reasoning_deadline` 后显示服务端给出的绝对时间；如果首个响应完成时没有该项，提示 `未确认`。非交互模式的警告写到 stderr。HTTP 200 本身不代表网关保留了持久推理参数。

`24h` 是服务端允许的时间窗口，不是最低运行时间。插件不会强制模型持续工作、启动后台作业、自动续期或绕过超时。退出 Pi 不会保留运行中的任务。`response.incomplete` 的原因为 `reasoning_deadline_exceeded` 时插件关闭开关；其他 API 错误交给 Pi 显示。

## 请求和回放

- 只改写目标模型的无状态 HTTP/SSE 请求。保留原有工具，添加托管工具 `{ "type": "clock" }`，设置 `reasoning.experimental.persistent.deadline` 为 `"24h"`、`store: false`，并在 `include` 中保留 `reasoning.encrypted_content`。
- 去掉固定的 `reasoning.effort`、Pi 在 `input` 中生成的 effort 设置和不兼容的 `truncation`。不向每个工具结果追加会续期的 `configuration_update`。
- 按输出项 ID 或工具调用 ID 匹配 Pi 正在回放的历史，补回 `reasoning_deadline`、`current_time_reminder`、`clock_call`、`clock_call_output` 等项，保持它们和工具调用、加密推理、消息 `phase` 的顺序。时钟由服务端运行，Pi 不会执行一个同名本地工具。
- 扩展的回放数据仅保存在内存里，Pi 自身的会话存储不变。上下文被压缩或编辑、用来定位计时项的消息被移除后，不能保证延续原截止时间。不要将重载或恢复会话当作恢复未完成任务。
- 不接管 `openai-completions`、`openai-codex-responses`、Conversations、`previous_response_id`、后台轮询或多智能体工作流。无法改写的请求会保留 Pi 原行为；命令行 `--persistent` 不是阻止普通请求发出的硬性约束。

## 开发和验收

```sh
npm ci --ignore-scripts
npm run check
npm pack --dry-run --ignore-scripts
```

测试包括请求转换、命令和会话状态、失败重试、到期以及真实 Pi CLI 对本机模拟 `/v1/responses` 的请求。测试只向 `127.0.0.1` 发送夹具，不需要 API 密钥。

公开发布前还需在授权的真实端点上用小任务验收：确认首次响应返回截止时间、连续工具结果不触发续期、新用户回合得到新截止时间、关闭后恢复固定档位，并检查取消、实际用量和代理超时。项目保持 `private: true`，不包含自动发布流程。

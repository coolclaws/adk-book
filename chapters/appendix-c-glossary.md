# 附录C 术语表

本术语表收录全书涉及的核心概念，按英文字母顺序排列。每个条目包含英文术语、中文译名及简要定义。

## A

**A2A (Agent-to-Agent Protocol)** | Agent 间通信协议

Google 提出的开放协议，允许不同框架、不同进程中的 Agent 通过标准化的网络接口进行跨边界通信与任务委托。详见第17章。

**Agent** | 智能体

ADK 中的核心抽象，代表一个具备自主决策能力的执行单元。Agent 可以调用模型、使用工具、管理状态，并与其他 Agent 协作。所有 Agent 均继承自 `BaseAgent`。

**Agent Tree** | 智能体树

由父子关系组成的 Agent 层级结构。根 Agent 由 Runner 直接执行，子 Agent 通过 `sub_agents` 字段注册，形成树状拓扑用于任务分解与委托。

**Artifact** | 制品 / 工件

Agent 在执行过程中产生或消费的二进制数据（如文件、图片），通过 `BaseArtifactService` 进行版本化存储与检索。

## B

**BaseAgent** | Agent 基类

所有 Agent 类型的抽象基类，定义了名称、描述、子 Agent 列表、生命周期回调等核心字段，以及 `run_async()` 执行入口。

**BaseLlm** | LLM 基类

大语言模型后端的抽象接口，定义了 `generate_content_async()` 流式生成方法和 `connect()` 实时通信方法。

## C

**Callback** | 回调

ADK 在 Agent 执行流程的关键节点提供的钩子函数。包括 `before_agent_callback`、`after_agent_callback`、`before_model_callback`、`after_model_callback`、`before_tool_callback`、`after_tool_callback` 等，允许开发者在不修改框架代码的前提下注入自定义逻辑。

**Code Executor** | 代码执行器

允许 Agent 执行模型生成的代码片段的组件。通过 `BaseCodeExecutor` 抽象，支持沙箱容器和本地进程等多种执行环境。

**Content** | 内容

模型输入输出的基本数据单元，由 `role`（角色）和 `parts`（内容片段列表）组成，对应 Gemini API 的 Content 类型。

## D

**Delegation** | 委托

一个 Agent 将任务转交给另一个 Agent 处理的机制。在 ADK 中通过模型的 Function Calling 能力实现——框架自动将子 Agent 注册为可调用的"函数"。

## E

**Escalate** | 上升 / 回退

子 Agent 将控制权交还给父 Agent 的动作，通常表示子 Agent 无法处理当前请求或已完成任务。通过 `EventActions.escalate` 字段触发。

**Event** | 事件

ADK 中所有组件间通信的基本载体。继承自 `LlmResponse`，携带模型输出、动作指令和元数据。每个 Event 标记了作者（`author`）和所属的调用 ID（`invocation_id`）。

**EventActions** | 事件动作

Event 中描述 Agent 决策的数据结构，包含状态变更（`state_delta`）、Agent 转移（`transfer_to_agent`）、上升（`escalate`）等操作指令。

## F

**Flow** | 执行流

ADK 内部对 Agent 执行过程的抽象，负责协调模型调用、工具执行和事件生成的循环过程。

**Function Calling** | 函数调用

LLM 根据上下文判断需要调用外部函数，并生成结构化的函数名和参数。ADK 的工具系统和多 Agent 委托机制均构建在此能力之上。

**FunctionTool** | 函数工具

将普通 Python 函数包装为 Agent 可用工具的类。自动从函数签名提取参数声明，是最常用的工具定义方式。

## G

**Grounding** | 接地 / 知识增强

通过外部知识源（如 Google Search、企业文档库）为模型提供事实依据，减少幻觉（hallucination）的技术手段。详见第14章。

## I

**Instruction** | 指令

传递给 LLM 的系统提示，指导 Agent 的行为方式和角色定义。ADK 支持静态指令（`static_instruction`）和动态指令（`instruction`，可接受回调函数）。

**InvocationContext** | 调用上下文

单次 Agent 调用的运行时上下文，包含 Session、服务引用、Agent 引用和调用 ID 等信息，在整个执行链路中向下传递。

## L

**LlmAgent** | LLM 智能体

ADK 中最核心的 Agent 实现，整合了模型调用、工具执行、回调链和代码执行等完整能力。`Agent` 是其在 API 中的别名。

**LlmRequest** | 模型请求

发送给 LLM 的请求对象，包含对话历史（`contents`）、系统指令、工具声明和生成配置等信息。

**LlmResponse** | 模型响应

LLM 返回的响应对象，包含生成的内容（文本、函数调用等）。`Event` 继承自此类。

## M

**Memory** | 记忆

跨会话持久化的知识存储。与 Session 内的短期状态不同，Memory 通过语义检索提供长期记忆能力，帮助 Agent 回忆历史交互中的关键信息。

**Model** | 模型

ADK 中对大语言模型的统称。通过 `BaseLlm` 接口抽象，支持 Gemini、Claude、GPT 等多种后端，由 `LlmRegistry` 统一管理。

## P

**Plugin** | 插件

ADK 的可扩展组件机制，通过 `BasePlugin` 接口允许第三方在框架的关键节点注入自定义逻辑。

## R

**RAG (Retrieval-Augmented Generation)** | 检索增强生成

将外部知识库的检索结果注入模型上下文的技术范式。在 ADK 中可通过工具、Grounding 或 Memory 服务等多种方式实现。

**Runner** | 运行器

ADK 的执行引擎，负责协调 Agent 执行、事件分发、状态持久化和服务编排。`Runner.run_async()` 是启动 Agent 执行的标准入口。

## S

**Session** | 会话

用户与 Agent 之间一次交互的容器，持有事件历史和键值状态（`state`）。由 `BaseSessionService` 管理其创建、检索和销毁。

**State** | 状态

Session 中的键值存储，用于在多轮对话中保持上下文信息。ADK 支持应用级、用户级和会话级三种状态作用域，通过 `app:`、`user:`、`session:` 前缀区分。

**Sub-Agent** | 子智能体

通过 `sub_agents` 字段注册在父 Agent 下的子级 Agent。父 Agent 可将特定任务委托给子 Agent 处理，实现能力分解。

## T

**Tool** | 工具

Agent 可调用的外部能力单元。ADK 中所有工具继承自 `BaseTool`，通过 `run_async()` 方法执行，并向模型暴露 OpenAPI 格式的函数声明。

**ToolContext** | 工具上下文

工具执行时的运行时上下文，提供对 Session 状态、Artifact 服务和事件操作的访问。工具函数可通过参数类型标注自动注入。

**Transfer** | 转移

在多 Agent 系统中，将对话控制权从当前 Agent 转移给另一个 Agent 的动作。通过 `EventActions.transfer_to_agent` 字段指定目标 Agent 名称。

## W

**Workflow Agent** | 工作流智能体

不包含 LLM 调用的编排型 Agent，通过固定的控制流模式（顺序、并行、循环）组合子 Agent。包括 `SequentialAgent`、`ParallelAgent` 和 `LoopAgent` 三种实现。

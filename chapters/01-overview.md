---
title: 第1章 ADK 总览
description: 介绍 Google Agent Development Kit 的设计理念、核心架构与生态定位
---

# 第1章 ADK 总览

## 1.1 什么是 ADK

Agent Development Kit（以下简称 ADK）是 Google 于 2025 年开源的 Python 框架，专门用于构建、编排和部署多模态 AI Agent。项目仓库位于 `google/adk-python`，以 Apache 2.0 许可证发布，包名为 `google-adk`。

```python
from google.adk import Agent, Runner

agent = Agent(
    name="greeting_agent",
    model="gemini-2.0-flash",
    instruction="你是一个友好的助手，用中文回答用户的问题。",
)
```

上面寥寥几行代码就定义了一个可运行的 Agent。ADK 的核心目标是：**让开发者用最少的胶水代码，将大语言模型的能力组装成可靠的智能体应用**。

## 1.2 核心设计原则

通读 ADK 源码，可以归纳出四条设计原则：

### 可组合性（Composability）

Agent 不是单一的整体，而是可以嵌套的树形结构。任何 `BaseAgent` 都可以拥有 `sub_agents`，形成父子关系。`SequentialAgent`、`ParallelAgent`、`LoopAgent` 三种工作流 Agent 天然支持子 Agent 的串行、并行和循环编排，而 `LlmAgent` 则可以通过 `transfer_to_agent` 机制在运行时将控制权动态转移给兄弟或子 Agent。

### 可扩展性（Extensibility）

框架在 Agent 生命周期的各个阶段都暴露了回调钩子：`before_agent_callback`、`after_agent_callback`、`before_model_callback`、`after_model_callback`、`before_tool_callback`、`after_tool_callback`。开发者可以在不修改框架代码的情况下注入自定义逻辑，实现日志记录、安全审计、A/B 测试等功能。

### 模型无关（Model-Agnostic）

虽然 ADK 与 Google Gemini 系列模型配合最为紧密，但其 `BaseLlm` 抽象和 `LLMRegistry` 注册机制允许接入任意模型后端。`model` 字段既可以是一个字符串标识符（如 `"gemini-2.0-flash"`），也可以是一个自定义的 `BaseLlm` 实例。

### 工具优先（Tool-First）

ADK 将"工具"视为一等公民。一个普通的 Python 函数只需要有类型标注和 docstring，就能被自动转换为 `FunctionTool`，其参数 schema 会从类型提示中自动推导。这种设计大幅降低了工具开发的门槛。

## 1.3 高层架构

ADK 的运行时管线可以用如下流程概括：

```
User Message
    |
    v
  Runner          -- 协调会话、事件循环
    |
    v
  Agent           -- 根 Agent（通常是 LlmAgent）
    |
    +---> Model   -- 调用 LLM 生成内容
    |
    +---> Tool    -- 执行函数调用
    |
    +---> Sub-Agent  -- 可选的子 Agent 委托
    |
    v
  Session         -- 持久化对话状态
    |
    v
  Event(s)        -- 返回给调用方的事件流
```

**Runner** 是执行入口。它持有一个根 Agent、一个 `SessionService`（管理会话持久化）和可选的 `ArtifactService`（管理文件制品）与 `MemoryService`（管理长期记忆）。当用户发送消息时，Runner 创建 `InvocationContext`，然后调用根 Agent 的 `run_async` 方法。

**Agent** 是核心抽象。`BaseAgent` 定义了 `run_async`（文本对话）和 `run_live`（音视频流式对话）两个入口方法，它们都是 `@final` 的——子类不可覆盖，只能实现 `_run_async_impl` 和 `_run_live_impl`。这种模板方法模式确保了回调钩子的统一执行。

**Model** 负责与大语言模型通信。`BaseLlm` 定义了 `generate_content` 和 `generate_content_stream` 两个核心方法。`LlmAgent` 内部通过 `BaseLlmFlow` 管理模型调用的完整生命周期，包括指令构建、工具声明注入、自动函数调用等。

**Tool** 封装了 Agent 可以调用的外部能力。`BaseTool` 定义了 `run_async` 和 `process_llm_request` 两个方法，前者执行工具逻辑，后者将工具声明添加到 LLM 请求中。

**Session** 维护对话上下文。每个 Session 包含一个事件列表和一个可变的 `state` 字典。`state` 在 Agent 之间共享，是实现 Agent 间数据传递的关键通道。

**Event** 是 ADK 中信息流转的基本单位。每个 Agent 的每次响应都被封装为一个 Event，其中包含 `content`（模型输出）、`actions`（状态变更、Agent 转移指令等）以及元数据。

## 1.4 与 LangChain / CrewAI 的对比

| 维度 | ADK | LangChain | CrewAI |
|------|-----|-----------|--------|
| 定位 | 端到端 Agent 框架 | 通用 LLM 应用框架 | 多 Agent 协作框架 |
| Agent 编排 | 树形结构 + 工作流 Agent | Chain / Graph | 角色分工 + 任务 |
| 工具定义 | 函数 + 类型标注自动推导 | 手动定义 Schema | 手动定义 |
| 模型集成 | Gemini 原生 + 可扩展 | 多模型适配器 | OpenAI 为主 |
| 会话管理 | 内置 SessionService | 外部 Memory 模块 | 内置 Memory |
| 多模态 | 原生支持音视频（Live API） | 需额外集成 | 不支持 |
| 部署 | CLI + Vertex AI Agent Engine | LangServe | 独立部署 |

ADK 最显著的优势在于：（1）与 Google 云基础设施（Vertex AI、Cloud Storage、BigQuery 等）的深度集成；（2）原生的多模态支持，包括 `run_live` 方法对实时音视频流的处理；（3）通过 A2A（Agent-to-Agent）协议实现跨框架的 Agent 互操作。

## 1.5 快速上手

安装 ADK：

```bash
pip install google-adk
```

一个完整的最小示例：

```python
import asyncio
from google.adk import Agent, Runner
from google.adk.sessions import InMemorySessionService

agent = Agent(
    name="math_agent",
    model="gemini-2.0-flash",
    instruction="你是一个数学助手。",
    tools=[],
)

runner = Runner(
    agent=agent,
    app_name="math_app",
    session_service=InMemorySessionService(),
)

async def main():
    session = await runner.session_service.create_session(
        app_name="math_app", user_id="user_1"
    )
    from google.genai import types
    content = types.Content(
        role="user",
        parts=[types.Part(text="1 + 1 等于多少？")]
    )
    async for event in runner.run_async(
        session_id=session.id, user_id="user_1", new_message=content
    ):
        if event.content and event.content.parts:
            print(event.content.parts[0].text)

asyncio.run(main())
```

## 1.6 本书路线图

本书将按照从宏观到微观的顺序，逐层剖析 ADK 的源码：

- 第2章：仓库结构与模块依赖
- 第3章：Agent 基类（BaseAgent）
- 第4章：LLM Agent 详解
- 第5章：工作流 Agent（Sequential / Parallel / Loop）
- 第6章：工具系统

后续章节将继续深入 Runner、Session、Event、Flow、Memory、Telemetry 等子系统。每一章都会结合源码片段进行分析，力求让读者不仅知其然，更知其所以然。

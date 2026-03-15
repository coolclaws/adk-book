---
title: 第2章 仓库结构
description: 详细解读 adk-python 仓库布局、模块职责与依赖关系
---

# 第2章 仓库结构

## 2.1 顶层视图

ADK 的 Python 包安装后位于 `google.adk` 命名空间下。顶层目录结构如下：

```
google/adk/
├── __init__.py          # 导出 Agent, Runner
├── runners.py           # Runner 类 —— 执行入口
├── version.py           # 版本号（如 "1.18.0"）
├── py.typed             # PEP 561 标记，支持类型检查
├── agents/              # Agent 体系
├── tools/               # 工具体系
├── models/              # LLM 抽象层
├── sessions/            # 会话管理
├── events/              # 事件模型
├── flows/               # LLM 调用流程编排
├── apps/                # 应用层封装（Web 服务）
├── artifacts/           # 文件制品管理
├── auth/                # 认证与凭证
├── memory/              # 长期记忆
├── telemetry/           # 可观测性（OpenTelemetry）
├── cli/                 # 命令行工具
├── a2a/                 # Agent-to-Agent 协议
├── code_executors/      # 代码执行器
├── evaluation/          # 评估框架
├── planners/            # 规划器
├── plugins/             # 插件系统
├── platform/            # 平台抽象（线程管理等）
├── dependencies/        # 依赖声明
├── errors/              # 统一错误类型
├── examples/            # 示例代码
├── integrations/        # 第三方集成（已独立）
├── built_in_agents/     # 内置 Agent
├── optimization/        # 优化工具
├── skills/              # Agent 技能
├── features/            # 特性标记
└── utils/               # 公共工具函数
```

`__init__.py` 的内容非常精简，只导出了两个核心符号：

```python
from .agents.llm_agent import Agent
from .runners import Runner

__all__ = ["Agent", "Runner"]
```

这意味着 `google.adk.Agent` 实际上就是 `LlmAgent` 的别名，而 `Runner` 是用户与框架交互的唯一入口类。这种极简的公开 API 体现了"简单入口、丰富内部"的设计思路。

## 2.2 核心模块详解

### agents/ —— Agent 体系

这是 ADK 最核心的目录，包含所有 Agent 类型的定义：

| 文件 | 职责 |
|------|------|
| `base_agent.py` | `BaseAgent` 基类，定义 Agent 树结构和生命周期 |
| `llm_agent.py` | `LlmAgent`（即 `Agent`），LLM 驱动的智能 Agent |
| `sequential_agent.py` | `SequentialAgent`，顺序执行子 Agent |
| `parallel_agent.py` | `ParallelAgent`，并行执行子 Agent |
| `loop_agent.py` | `LoopAgent`，循环执行子 Agent |
| `invocation_context.py` | `InvocationContext`，单次调用的上下文 |
| `callback_context.py` | `CallbackContext`，回调中可访问的上下文 |
| `run_config.py` | 运行配置（流式模式、语音设置等） |
| `live_request_queue.py` | Live 模式下的请求队列 |

### tools/ —— 工具体系

工具目录的文件数量最多，反映了"工具优先"的设计理念：

| 文件/目录 | 职责 |
|-----------|------|
| `base_tool.py` | `BaseTool` 抽象基类 |
| `function_tool.py` | `FunctionTool`，将 Python 函数包装为工具 |
| `base_toolset.py` | `BaseToolset`，工具集抽象 |
| `tool_context.py` | `ToolContext`，工具执行上下文 |
| `google_search_tool.py` | Gemini 内置 Google 搜索 |
| `authenticated_function_tool.py` | 带认证的函数工具 |
| `agent_tool.py` | 将 Agent 包装为工具 |
| `transfer_to_agent_tool.py` | Agent 转移工具 |
| `exit_loop_tool.py` | 退出循环的工具 |
| `mcp_tool/` | Model Context Protocol 集成 |
| `openapi_tool/` | OpenAPI 规范工具生成 |

### models/ —— LLM 抽象层

```
models/
├── base_llm.py          # BaseLlm 抽象
├── llm_request.py       # LlmRequest 数据模型
├── llm_response.py      # LlmResponse 数据模型
├── registry.py          # LLMRegistry 模型注册表
├── gemini_llm.py        # Gemini 模型实现
└── lite_llm.py          # LiteLLM 适配器
```

`LLMRegistry` 采用工厂模式，根据模型名称字符串创建对应的 `BaseLlm` 实例。这使得 `LlmAgent` 的 `model` 字段可以用简单的字符串指定模型。

### sessions/ —— 会话管理

```
sessions/
├── base_session_service.py      # 会话服务抽象
├── in_memory_session_service.py # 内存实现（开发用）
├── database_session_service.py  # SQLAlchemy 数据库实现
├── vertex_ai_session_service.py # Vertex AI 托管实现
└── session.py                   # Session 数据模型
```

会话服务支持可插拔存储后端，`Session` 对象包含 `events`（事件历史）和 `state`（可变状态字典）。

### flows/ —— LLM 调用流程

```
flows/
└── llm_flows/
    ├── base_llm_flow.py    # 基类，定义 run_async / run_live
    ├── auto_flow.py        # AutoFlow —— 自动处理工具调用和 Agent 转移
    ├── single_flow.py      # SingleFlow —— 单次模型调用
    ├── contents.py         # 内容组装逻辑
    └── functions.py        # 函数调用处理
```

Flow 是 Agent 和 Model 之间的中间层。`AutoFlow` 实现了完整的"调用模型 -> 解析工具调用 -> 执行工具 -> 反馈结果 -> 再次调用模型"的循环，直到模型给出最终回复或需要 Agent 转移。

### events/ —— 事件模型

```python
# events/event.py 核心结构
class Event(BaseModel):
    invocation_id: str       # 调用标识
    author: str              # 事件作者（Agent 名称或 "user"）
    content: Optional[Content]  # 模型输出内容
    actions: EventActions    # 状态变更、Agent 转移等
    branch: Optional[str]   # 并行执行时的分支标识
```

Event 是 ADK 中信息流转的原子单位，所有的 Agent 输出都通过异步生成器 `yield` 为 Event。

## 2.3 模块依赖关系

ADK 模块间的依赖关系可以用层次图表示：

```
               ┌─────────┐
               │  Runner  │  <-- 顶层入口
               └────┬─────┘
                    │
          ┌─────────┼──────────┐
          │         │          │
    ┌─────┴───┐ ┌───┴───┐ ┌───┴─────┐
    │ Agents  │ │Session│ │Artifact │
    └────┬────┘ └───────┘ └─────────┘
         │
    ┌────┼──────────┐
    │    │          │
┌───┴──┐ ┌──┴──┐ ┌──┴───┐
│Flows │ │Tools│ │Models│
└──────┘ └─────┘ └──────┘
         │
    ┌────┴────┐
    │  Auth   │
    └─────────┘
```

关键的依赖规则：

1. **Runner** 依赖 agents、sessions、artifacts、memory、events
2. **agents** 依赖 flows、tools、models、events
3. **flows** 依赖 models、tools（在 Flow 内部编排模型调用和工具执行）
4. **tools** 依赖 auth（认证工具需要凭证服务）
5. **utils** 被所有模块引用，是纯工具层

## 2.4 命名空间与包结构

ADK 使用 Python 命名空间包（namespace package）机制。`google` 和 `google.adk` 都是命名空间包，这使得 `google.adk` 能够与其他 `google.*` 包（如 `google.auth`、`google.cloud`）共存于同一个命名空间下。

在 `pyproject.toml` 中，ADK 声明了 CLI 入口点：

```toml
[project.scripts]
adk = "google.adk.cli:main"
```

这意味着安装 ADK 后，可以直接在终端使用 `adk` 命令启动开发服务器、运行评估等。

## 2.5 构建与依赖

ADK 的核心依赖包括：

- **google-genai**：Google GenAI SDK，提供 Gemini 模型访问和类型定义
- **pydantic**：数据验证和序列化（BaseAgent 继承自 `pydantic.BaseModel`）
- **opentelemetry-\***：可观测性支持
- **fastapi / uvicorn**：Web 服务（`apps/` 目录使用）
- **sqlalchemy**：数据库会话存储

可选依赖组涵盖了 LangChain 集成、CrewAI 集成、评估工具等，体现了 ADK 良好的模块化设计——核心足够精简，扩展按需安装。

## 2.6 小结

ADK 的仓库结构体现了清晰的关注点分离：`agents/` 定义"谁来做"，`tools/` 定义"能做什么"，`models/` 定义"谁来想"，`flows/` 定义"怎么做"，`sessions/` 定义"记住什么"，`runners.py` 将它们串联起来。理解了这个布局，后续章节的源码分析就有了坚实的坐标系。

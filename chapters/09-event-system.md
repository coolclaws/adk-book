---
title: 第9章 事件系统
description: 深入分析 events/ 模块，涵盖 Event 类、事件类型、事件动作、内容结构和事件流机制
---

# 第9章 事件系统

事件（Event）是 ADK 架构中的信息货币——Agent、用户、工具之间的所有交互都被建模为事件流。理解事件系统，就是理解 ADK 数据流动的本质。

## 9.1 Event 数据模型

`Event` 类定义在 `events/event.py` 中，继承自 `LlmResponse`，代表"Agent 与用户之间对话中的一个事件"：

```python
class Event(LlmResponse):
    # 身份标识
    id: str                          # 唯一标识，自动生成
    invocation_id: str               # 所属调用的 ID
    timestamp: float                 # 时间戳，自动填充

    # 归属
    author: str                      # "user" 或 Agent 名称

    # 行为
    actions: EventActions            # 事件携带的动作

    # 层级
    branch: Optional[str] = None     # 如 "agent_1.agent_2.agent_3"

    # 长运行工具
    long_running_tool_ids: Optional[set[str]] = None
```

`branch` 字段是多 Agent 场景中的重要机制。当子 Agent 运行时，其事件的 `branch` 会记录层级路径（如 `"coordinator.researcher"`），使得兄弟 Agent 无法访问彼此的对话历史，实现了**对话隔离**。

## 9.2 Content 与 Part 结构

Event 的内容来自父类 `LlmResponse`，使用 Google GenAI 的 `Content` 和 `Part` 结构：

```python
# Content 结构
class Content:
    role: str          # "user" 或 "model"
    parts: list[Part]  # 内容片段列表

# Part 可以是多种类型
class Part:
    text: str                        # 纯文本
    inline_data: Blob                # 二进制数据（图片等）
    function_call: FunctionCall      # 函数调用
    function_response: FunctionResponse  # 函数返回
    # ... 其他类型
```

这种结构支持多模态内容——同一个事件可以包含文本、图片、函数调用等多种类型的片段。ADK 充分利用了这一能力，将工具调用和响应也建模为 Content 的一部分。

## 9.3 EventActions：事件的行为载体

`EventActions` 是事件系统中最丰富的数据结构之一，定义在 `events/event_actions.py` 中：

```python
class EventActions(BaseModel):
    # 状态管理
    state_delta: dict[str, object] = Field(default_factory=dict)
    artifact_delta: dict[str, int] = Field(default_factory=dict)

    # Agent 协作
    transfer_to_agent: Optional[str] = None
    escalate: Optional[bool] = None
    end_of_agent: Optional[bool] = None

    # 工具交互
    requested_auth_configs: dict[str, AuthConfig] = Field(default_factory=dict)
    requested_tool_confirmations: dict[str, ToolConfirmation] = Field(default_factory=dict)

    # 高级控制
    skip_summarization: Optional[bool] = None
    compaction: Optional[EventCompaction] = None
    agent_state: Optional[dict[str, Any]] = None
    render_ui_widgets: Optional[list[UiWidget]] = None
```

每个字段都对应一种系统行为：

- **`state_delta`**：状态增量，告诉 SessionService 需要更新哪些键值
- **`artifact_delta`**：Artifact 变更记录，键是文件名，值是版本号
- **`transfer_to_agent`**：Agent 转移指令，指定目标 Agent 名称
- **`escalate`**：向上级 Agent 升级处理
- **`end_of_agent`**：标记当前 Agent 完成执行
- **`requested_auth_configs`**：工具请求的认证配置
- **`requested_tool_confirmations`**：需要用户确认的工具操作
- **`skip_summarization`**：跳过函数响应的 LLM 摘要

## 9.4 函数调用与函数响应事件

ADK 中工具调用的完整生命周期通过两种事件表达：

### 函数调用事件

当 LLM 决定调用工具时，产生一个包含 `FunctionCall` Part 的事件：

```python
# LLM 返回的函数调用
event.content = Content(
    role="model",
    parts=[Part(function_call=FunctionCall(
        name="search",
        args={"query": "ADK documentation"}
    ))]
)
```

### 函数响应事件

工具执行后，框架生成函数响应事件：

```python
# 工具执行结果
event.content = Content(
    role="user",  # 函数响应以 user 角色发送
    parts=[Part(function_response=FunctionResponse(
        name="search",
        response={"results": [...]}
    ))]
)
```

Event 类提供了便捷的提取方法：

```python
def get_function_calls(self) -> list[FunctionCall]:
    """从 content.parts 中提取所有 FunctionCall 对象"""
    return [part.function_call for part in self.content.parts
            if part.function_call]

def get_function_responses(self) -> list[FunctionResponse]:
    """从 content.parts 中提取所有 FunctionResponse 对象"""
    return [part.function_response for part in self.content.parts
            if part.function_response]
```

## 9.5 事件的终止判定

`is_final_response()` 方法是事件循环中的关键决策点：

```python
def is_final_response(self) -> bool:
    # 如果包含函数调用 -> 不是最终响应
    if self.get_function_calls():
        return False
    # 如果包含函数响应 -> 不是最终响应
    if self.get_function_responses():
        return False
    # 如果是部分事件（流式） -> 不是最终响应
    if self.partial:
        return False
    # 如果末尾是代码执行结果 -> 不是最终响应
    if self.has_trailing_code_execution_result():
        return False
    return True
```

只有当事件不包含函数调用/响应、不是流式片段、没有待处理的代码执行结果时，才被视为最终响应。这一判断直接控制了 Flow 执行循环的终止。

## 9.6 事件流的传播机制

### 从 Agent 到 Runner

事件以 Python 异步生成器的形式向上传播：

```python
# Agent 产生事件
class BaseAgent:
    async def run_async(self, ctx) -> AsyncGenerator[Event, None]:
        yield event  # 向调用方产出事件

# Runner 消费事件
class Runner:
    async def run_async(self, ...):
        async for event in agent.run_async(ctx):
            # 过滤、持久化、产出
            if self._should_append_event(event):
                await session_service.append_event(session, event)
            yield event
```

### 流式事件

ADK 支持流式传输——LLM 生成文本时，每个片段作为 `partial=True` 的事件即时产出：

```python
# 流式事件序列
Event(content="你", partial=True)
Event(content="你好", partial=True)
Event(content="你好，", partial=True)
Event(content="你好，有什么可以帮助你的？", partial=False)  # 最终事件
```

`partial` 事件不会被写入 Session（在 `append_event` 中被跳过），只有最终的完整事件才会持久化。这在保证实时性的同时避免了存储冗余。

### Live 模式的事件缓冲

在 `run_live` 模式下（实时音视频交互），事件处理有额外的缓冲逻辑：

```python
# Runner 中的 live 模式缓冲
# 在转录进行期间缓冲函数调用事件
# 转录完成后再释放缓冲的事件
# 避免音频数据被写入 Session（inline_data 过大）
```

这一设计确保了实时交互中函数调用的正确时序。

## 9.7 事件压缩

当会话事件列表过长时，ADK 支持事件压缩（Event Compaction）：

```python
class EventCompaction(BaseModel):
    """事件压缩配置"""
    # 滑动窗口策略：只保留最近 N 个事件
    # 压缩后的事件通过 actions.compaction 字段标记
```

Runner 在所有 Agent 事件产出后检查压缩配置，执行 `_run_compaction_for_sliding_window()`，确保会话历史不会无限增长。

## 9.8 事件与状态更新的原子性

事件和状态更新紧密耦合。当 `append_event` 被调用时，事件的 `actions.state_delta` 会被原子性地应用到 Session 状态中：

```python
async def append_event(self, session, event):
    # 1. 应用 temp: 状态（仅内存）
    self._apply_temp_state(session, event)
    # 2. 从 delta 中移除 temp 键
    event = self._trim_temp_delta_state(event)
    # 3. 更新持久化状态
    self._update_session_state(session, event)
    # 4. 追加事件
    session.events.append(event)
```

这种设计保证了"事件是状态变更的唯一来源"——状态不会在事件之外被悄悄修改，使得系统具备了事件溯源（Event Sourcing）的特性。

## 9.9 小结

ADK 的事件系统是整个框架的神经系统。`Event` 类通过继承 `LlmResponse` 获得了多模态内容表达能力，`EventActions` 则赋予了事件驱动系统行为的能力——从状态更新到 Agent 转移，从认证请求到 UI 渲染。异步生成器的事件传播模式、流式传输的 partial 机制、以及事件与状态的原子绑定，共同构成了一个高效、可靠、可追溯的事件驱动架构。

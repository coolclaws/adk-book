---
title: 第17章 A2A 协议
description: 深入分析 ADK a2a/ 模块，理解 Agent 间通信的标准化协议实现
---

# 第17章 A2A 协议

当 AI Agent 生态日益丰富，一个不可回避的问题浮现：不同框架构建的 Agent 如何相互通信？Google 提出了 Agent-to-Agent（A2A）协议来回答这个问题，而 ADK 的 `a2a/` 模块提供了该协议的原生支持。本章将深入分析 ADK 如何将内部的 Agent 执行模型映射到 A2A 协议的标准接口上。

## 17.1 A2A 协议概述

A2A 是一个基于 JSON-RPC 的 Agent 间通信协议，它定义了三个核心概念：

- **AgentCard**：Agent 的自我描述文档，包括名称、能力、技能列表、支持的输入输出格式等
- **Task**：一次交互的生命周期容器，经历 submitted -> working -> completed/failed 等状态转换
- **Message/Artifact**：Task 中传递的消息和产出物

ADK 的 `a2a/` 模块位于框架和 A2A SDK（`a2a` 包）之间的适配层，负责双向转换。

## 17.2 模块结构

`a2a/` 模块组织为四个子目录：

```
a2a/
├── converters/       # 格式转换器
│   ├── event_converter.py    # ADK Event -> A2A Event
│   ├── part_converter.py     # GenAI Part <-> A2A Part
│   ├── request_converter.py  # A2A Request -> Agent Run Request
│   └── utils.py
├── executor/         # Agent 执行器
│   ├── a2a_agent_executor.py
│   └── task_result_aggregator.py
├── utils/            # 工具函数
│   ├── agent_card_builder.py
│   └── agent_to_a2a.py
└── logs/             # 日志工具
```

这种分层清晰地体现了「关注点分离」原则：转换器处理数据格式映射，执行器处理业务逻辑，工具函数处理应用组装。

## 17.3 to_a2a：一行代码暴露 A2A 服务

`to_a2a()` 是将 ADK Agent 转换为 A2A 服务的入口函数：

```python
@a2a_experimental
def to_a2a(
    agent: BaseAgent,
    *,
    host: str = "localhost",
    port: int = 8000,
    protocol: str = "http",
    agent_card: Optional[Union[AgentCard, str]] = None,
    runner: Optional[Runner] = None,
) -> Starlette:
```

它返回一个标准的 Starlette ASGI 应用，可以直接用 uvicorn 启动。内部组装了完整的 A2A 服务栈：

```python
# 创建任务存储
task_store = InMemoryTaskStore()

# 创建 Agent 执行器
agent_executor = A2aAgentExecutor(runner=runner or create_runner)

# 创建请求处理器
request_handler = DefaultRequestHandler(
    agent_executor=agent_executor, task_store=task_store
)

# 构建 Agent Card
card_builder = AgentCardBuilder(agent=agent, rpc_url=rpc_url)

# 组装 A2A Starlette 应用
a2a_app = A2AStarletteApplication(
    agent_card=final_agent_card,
    http_handler=request_handler,
)
```

`create_runner` 是一个延迟创建的工厂函数——Runner 在首次请求到达时才被实例化。这种设计支持异步初始化场景，同时也允许用户传入预配置的 Runner 以使用自定义的服务实现。

## 17.4 A2aAgentExecutor：请求执行核心

`A2aAgentExecutor` 实现了 A2A SDK 的 `AgentExecutor` 接口，是整个适配层的核心：

```python
class A2aAgentExecutor(AgentExecutor):
    def __init__(
        self, *,
        runner: Runner | Callable[..., Runner | Awaitable[Runner]],
        config: Optional[A2aAgentExecutorConfig] = None,
    ):
        self._runner = runner
        self._config = config or A2aAgentExecutorConfig()

    async def execute(
        self, context: RequestContext, event_queue: EventQueue,
    ):
        """执行 A2A 请求，将更新发布到事件队列。"""
```

`execute` 方法的工作流程体现了 A2A 请求到 ADK 执行的完整映射：

**步骤一：发布任务提交事件。** 对于新任务，首先发送 `submitted` 状态：

```python
if not context.current_task:
    await event_queue.enqueue_event(
        TaskStatusUpdateEvent(
            task_id=context.task_id,
            status=TaskStatus(state=TaskState.submitted, ...),
        )
    )
```

**步骤二：转换请求格式。** 将 A2A 的 `RequestContext` 转换为 ADK 的 `AgentRunRequest`，包括消息内容、用户 ID、会话 ID 等字段的映射。

**步骤三：准备会话。** 查找或创建 ADK 会话，确保状态持续性。

**步骤四：执行 Agent 并流式转发事件。** 这是最关键的步骤：

```python
task_result_aggregator = TaskResultAggregator()
async with Aclosing(runner.run_async(**vars(run_request))) as agen:
    async for adk_event in agen:
        for a2a_event in self._config.event_converter(
            adk_event, invocation_context,
            context.task_id, context.context_id,
            self._config.gen_ai_part_converter,
        ):
            task_result_aggregator.process_event(a2a_event)
            await event_queue.enqueue_event(a2a_event)
```

ADK Agent 产生的每个事件都实时转换为 A2A 事件并发布到事件队列。`TaskResultAggregator` 同时跟踪任务的整体状态，在所有事件处理完毕后发布最终的完成或失败状态。

**步骤五：发布最终结果。** 如果任务正常完成且有输出内容，将最后一条消息作为 Artifact 发布：

```python
if task_result_aggregator.task_state == TaskState.working and \
   task_result_aggregator.task_status_message is not None:
    await event_queue.enqueue_event(
        TaskArtifactUpdateEvent(
            task_id=context.task_id,
            artifact=Artifact(
                artifact_id=str(uuid.uuid4()),
                parts=task_result_aggregator.task_status_message.parts,
            ),
        )
    )
    await event_queue.enqueue_event(
        TaskStatusUpdateEvent(
            status=TaskStatus(state=TaskState.completed, ...),
            final=True,
        )
    )
```

## 17.5 转换器系统

转换器是 A2A 集成中工作量最大的部分，它处理了两套数据模型之间的精确映射。

**Part 转换器** 处理消息内容的双向转换：

```python
# 类型定义：可自定义的转换函数
A2APartToGenAIPartConverter = Callable[...]
GenAIPartToA2APartConverter = Callable[...]
```

ADK 使用 `google.genai.types.Part`（支持文本、内联数据、文件引用、函数调用等），A2A 使用 `TextPart` 和 `DataPart`。转换器需要处理函数调用的特殊编码——A2A 没有原生的函数调用概念，ADK 将其编码为带有元数据标记的 `DataPart`。

**Event 转换器** 将 ADK 的 Event 流映射为 A2A 的事件流：

```python
AdkEventToA2AEventsConverter = Callable[
    [Event, InvocationContext, Optional[str], Optional[str],
     GenAIPartToA2APartConverter],
    List[A2AEvent],
]
```

一个 ADK Event 可能产生多个 A2A 事件——例如，一个包含文本响应和工具调用的 Event 需要被拆分为状态更新事件和产物更新事件。

**请求转换器** 将 A2A 的入站请求转换为 ADK 的运行请求，包括从 A2A 消息中提取用户内容、映射上下文 ID 到会话 ID 等。

## 17.6 可配置的转换策略

`A2aAgentExecutorConfig` 允许替换所有转换器的默认实现：

```python
class A2aAgentExecutorConfig(BaseModel):
    a2a_part_converter: A2APartToGenAIPartConverter = convert_a2a_part_to_genai_part
    gen_ai_part_converter: GenAIPartToA2APartConverter = convert_genai_part_to_a2a_part
    request_converter: A2ARequestToAgentRunRequestConverter = ...
    event_converter: AdkEventToA2AEventsConverter = convert_event_to_a2a_events
```

所有转换器都是类型别名指向的 `Callable`，用户可以传入自定义函数来覆盖默认行为。这种设计在保持易用性的同时提供了完全的可定制性——对于标准场景使用默认转换器，对于特殊的 Agent 交互模式（如二进制数据传输、自定义元数据）则替换相应的转换函数。

## 17.7 AgentCard 自动生成

`AgentCardBuilder` 可以从 ADK Agent 的元数据自动生成 A2A AgentCard，无需手动编写。它提取 Agent 的名称、描述、技能列表等信息，填充到标准化的 AgentCard 结构中。用户也可以传入预定义的 AgentCard（JSON 文件或对象）来覆盖自动生成的内容。

## 17.8 与其他框架的互操作

A2A 协议的核心价值在于互操作性。一个用 ADK 构建的 Agent 可以：

- 作为 A2A 服务端，接受来自任何支持 A2A 协议的客户端（LangChain、CrewAI 等）的请求
- 通过 A2A 客户端调用其他框架暴露的 Agent 服务

ADK 的 `@a2a_experimental` 装饰器标记了这些 API 仍处于实验阶段，接口可能随 A2A 协议规范的演进而调整。但核心的架构模式——转换器、执行器、事件队列——已经趋于稳定。

## 17.9 小结

A2A 模块展示了 ADK 如何在保持内部执行模型不变的前提下，通过一层薄适配实现标准化协议支持。转换器系统将「协议适配」这一本质上复杂的问题分解为独立可替换的小函数，执行器将 ADK 的异步事件流无缝桥接到 A2A 的任务生命周期。整个设计遵循了一个核心原则：框架内部的复杂性不应泄漏到协议层，协议层的约束也不应反向影响框架内部的设计。

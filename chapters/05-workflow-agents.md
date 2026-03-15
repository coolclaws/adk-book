---
title: 第5章 工作流 Agent
description: 解析 SequentialAgent、ParallelAgent 和 LoopAgent 的编排策略
---

# 第5章 工作流 Agent

## 5.1 两种编排范式

ADK 提供了两种截然不同的 Agent 编排方式：

1. **LLM 驱动编排**：`LlmAgent` 通过 `transfer_to_agent` 机制让模型自主决定下一步调用哪个 Agent。这种方式灵活但不可预测。
2. **确定性编排**：`SequentialAgent`、`ParallelAgent`、`LoopAgent` 以固定的模式组合子 Agent。执行顺序由代码决定，完全可预测。

工作流 Agent 都继承自 `BaseAgent`，但它们不调用任何 LLM——它们只负责按照预定策略驱动子 Agent 的执行。

## 5.2 SequentialAgent —— 顺序执行

### 核心逻辑

`SequentialAgent` 按照 `sub_agents` 列表的顺序，依次运行每个子 Agent：

```python
class SequentialAgent(BaseAgent):
    @override
    async def _run_async_impl(self, ctx):
        if not self.sub_agents:
            return

        agent_state = self._load_agent_state(ctx, SequentialAgentState)
        start_index = self._get_start_index(agent_state)

        for i in range(start_index, len(self.sub_agents)):
            sub_agent = self.sub_agents[i]

            # 记录当前执行位置（用于恢复）
            if ctx.is_resumable and not resuming_sub_agent:
                agent_state = SequentialAgentState(
                    current_sub_agent=sub_agent.name
                )
                ctx.set_agent_state(self.name, agent_state=agent_state)
                yield self._create_agent_state_event(ctx)

            # 运行子 Agent 并透传事件
            async with Aclosing(sub_agent.run_async(ctx)) as agen:
                async for event in agen:
                    yield event
                    if ctx.should_pause_invocation(event):
                        return  # 暂停，退出循环
```

几个关键设计点：

**状态恢复**：`SequentialAgentState` 记录了当前正在执行的子 Agent 名称。当调用因长时间运行的工具而暂停后，恢复时可以从断点处继续，而不是从头开始。

**事件透传**：子 Agent 产生的所有 Event 都直接 `yield` 给调用方，SequentialAgent 自身不生产任何内容事件。

### 起始索引计算

```python
def _get_start_index(self, agent_state):
    if not agent_state:
        return 0
    if not agent_state.current_sub_agent:
        return len(self.sub_agents)  # 已完成
    try:
        sub_agent_names = [sa.name for sa in self.sub_agents]
        return sub_agent_names.index(agent_state.current_sub_agent)
    except ValueError:
        return 0  # 子 Agent 被移除，从头开始
```

### Live 模式的特殊处理

在 `run_live` 模式下，音视频流是连续的，无法自然判断一个 Agent 何时"完成"。SequentialAgent 通过注入 `task_completed` 工具来解决这个问题：

```python
@override
async def _run_live_impl(self, ctx):
    for sub_agent in self.sub_agents:
        def task_completed():
            """Signals that the agent has completed the task."""
            return 'Task completion signaled.'

        if isinstance(sub_agent, LlmAgent):
            sub_agent.tools.append(task_completed)
            sub_agent.instruction += (
                f"If you finished the user's request, "
                f"call the {task_completed.__name__} function to exit."
            )

    for sub_agent in self.sub_agents:
        async with Aclosing(sub_agent.run_live(ctx)) as agen:
            async for event in agen:
                yield event
```

这是一个巧妙的设计：通过给每个子 Agent 动态添加一个"完成信号"工具，让模型自己判断任务是否完成并主动退出。

### 典型用法

```python
from google.adk import Agent
from google.adk.agents import SequentialAgent

researcher = Agent(
    name="researcher",
    model="gemini-2.0-flash",
    instruction="研究用户的问题，将结果写入详细报告。",
    output_key="research_result",
)

writer = Agent(
    name="writer",
    model="gemini-2.0-flash",
    instruction="根据以下研究结果撰写文章：\n{research_result}",
)

pipeline = SequentialAgent(
    name="research_pipeline",
    sub_agents=[researcher, writer],
)
```

通过 `output_key` + `instruction` 占位符，两个 Agent 形成了数据管道。

## 5.3 ParallelAgent —— 并行执行

### 核心逻辑

`ParallelAgent` 同时启动所有子 Agent，每个子 Agent 在独立的分支上下文中运行：

```python
class ParallelAgent(BaseAgent):
    @override
    async def _run_async_impl(self, ctx):
        if not self.sub_agents:
            return

        agent_runs = []
        for sub_agent in self.sub_agents:
            # 为每个子 Agent 创建隔离的分支上下文
            sub_agent_ctx = _create_branch_ctx_for_sub_agent(
                self, sub_agent, ctx
            )
            if not sub_agent_ctx.end_of_agents.get(sub_agent.name):
                agent_runs.append(sub_agent.run_async(sub_agent_ctx))

        # 合并所有子 Agent 的事件流
        merge_func = (
            _merge_agent_run
            if sys.version_info >= (3, 11)
            else _merge_agent_run_pre_3_11
        )
        async with Aclosing(merge_func(agent_runs)) as agen:
            async for event in agen:
                yield event
```

### 分支隔离

每个子 Agent 运行在独立的分支（branch）中，通过 `_create_branch_ctx_for_sub_agent` 创建：

```python
def _create_branch_ctx_for_sub_agent(agent, sub_agent, ctx):
    ctx = ctx.model_copy()
    branch_suffix = f'{agent.name}.{sub_agent.name}'
    ctx.branch = (
        f'{ctx.branch}.{branch_suffix}' if ctx.branch
        else branch_suffix
    )
    return ctx
```

分支标识格式如 `"parallel_agent.sub_agent_a"`，确保不同子 Agent 的事件可以被区分和追踪。

### 事件合并策略

`_merge_agent_run` 的实现非常精巧。它使用 `asyncio.Queue` 和 `asyncio.TaskGroup` 将多个异步生成器的事件交织在一起，同时保证每个子 Agent 的事件是按顺序处理的：

```python
async def _merge_agent_run(agent_runs):
    sentinel = object()
    queue = asyncio.Queue()

    async def process_an_agent(events_for_one_agent):
        try:
            async for event in events_for_one_agent:
                resume_signal = asyncio.Event()
                await queue.put((event, resume_signal))
                # 等待事件被消费后再继续生成
                await resume_signal.wait()
        finally:
            await queue.put((sentinel, None))

    async with asyncio.TaskGroup() as tg:
        for events in agent_runs:
            tg.create_task(process_an_agent(events))

        sentinel_count = 0
        while sentinel_count < len(agent_runs):
            event, resume_signal = await queue.get()
            if event is sentinel:
                sentinel_count += 1
            else:
                yield event
                resume_signal.set()  # 通知子 Agent 继续
```

关键机制：`resume_signal` 确保了背压控制——每个子 Agent 在产生一个事件后会暂停，直到该事件被上游消费。这避免了快速的 Agent 产生大量未处理事件。

### 注意事项

`ParallelAgent` 不支持 `run_live` 模式，因为多个 Agent 同时处理同一个音视频流在语义上不明确。

## 5.4 LoopAgent —— 循环执行

### 核心逻辑

`LoopAgent` 重复执行子 Agent 序列，直到满足退出条件：

```python
class LoopAgent(BaseAgent):
    max_iterations: Optional[int] = None

    @override
    async def _run_async_impl(self, ctx):
        if not self.sub_agents:
            return

        agent_state = self._load_agent_state(ctx, LoopAgentState)
        times_looped, start_index = self._get_start_state(agent_state)

        should_exit = False
        while (not self.max_iterations
               or times_looped < self.max_iterations) and not should_exit:
            for i in range(start_index, len(self.sub_agents)):
                sub_agent = self.sub_agents[i]

                async with Aclosing(sub_agent.run_async(ctx)) as agen:
                    async for event in agen:
                        yield event
                        if event.actions.escalate:
                            should_exit = True

                if should_exit:
                    break

            start_index = 0
            times_looped += 1
            ctx.reset_sub_agent_states(self.name)
```

### 终止条件

LoopAgent 有两种退出方式：

1. **max_iterations**：达到最大迭代次数后自动退出
2. **escalate**：子 Agent 在事件中设置 `event.actions.escalate = True`，触发立即退出

ADK 还提供了内置的 `exit_loop_tool`，可以作为工具绑定到 LoopAgent 的子 Agent 上，让 LLM 自主决定何时退出循环。

### 状态管理

`LoopAgentState` 记录了两个关键信息：

```python
class LoopAgentState(BaseAgentState):
    current_sub_agent: str = ''    # 当前子 Agent
    times_looped: int = 0          # 已循环次数
```

每次循环结束后，`ctx.reset_sub_agent_states(self.name)` 会重置所有子 Agent 的状态，为下一轮循环提供干净的起点。

### 典型用法：自我纠正

```python
from google.adk import Agent
from google.adk.agents import LoopAgent

coder = Agent(
    name="coder",
    model="gemini-2.0-flash",
    instruction="根据需求编写代码。",
    output_key="code",
)

reviewer = Agent(
    name="reviewer",
    model="gemini-2.0-flash",
    instruction="""审查以下代码：{code}
    如果代码正确，调用 exit_loop 工具退出。
    如果有问题，提供修改建议。""",
    tools=[exit_loop],
)

loop = LoopAgent(
    name="code_review_loop",
    sub_agents=[coder, reviewer],
    max_iterations=3,  # 最多修改3轮
)
```

## 5.5 组合使用

工作流 Agent 可以自由嵌套，构建复杂的执行拓扑：

```python
pipeline = SequentialAgent(
    name="pipeline",
    sub_agents=[
        ParallelAgent(
            name="parallel_research",
            sub_agents=[researcher_a, researcher_b],
        ),
        LoopAgent(
            name="refinement",
            sub_agents=[writer, editor],
            max_iterations=2,
        ),
        publisher,
    ],
)
```

这个管线先并行执行两个研究 Agent，再循环执行"写作-编辑"流程，最后由发布 Agent 完成最终输出。

## 5.6 与 LLM 编排的对比

| 维度 | 工作流 Agent | LLM 编排（transfer_to_agent） |
|------|-------------|-------------------------------|
| 执行顺序 | 确定性 | 模型决定 |
| 可预测性 | 高 | 低 |
| 灵活性 | 低 | 高 |
| 调试难度 | 低 | 高 |
| 适用场景 | 固定流程 | 开放式任务 |

实践中，两种范式经常混合使用：工作流 Agent 定义宏观流程框架，每个步骤内部使用 LlmAgent 的动态能力处理具体任务。

## 5.7 小结

三种工作流 Agent 提供了确定性编排的全部基本模式：`SequentialAgent` 对应串行管道，`ParallelAgent` 对应扇出-汇聚，`LoopAgent` 对应迭代优化。它们的实现都很精简（每个不超过 170 行代码），但通过与 Agent 树结构和状态恢复机制的结合，能够支撑复杂的多 Agent 工作流。三者的共同特点是自身不调用 LLM、不产生内容事件，纯粹作为子 Agent 的编排器存在。

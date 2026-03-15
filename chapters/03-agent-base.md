---
title: 第3章 Agent 基类
description: 深入剖析 BaseAgent 的设计、生命周期、树结构与回调机制
---

# 第3章 Agent 基类

## 3.1 类继承体系

ADK 的 Agent 体系采用经典的继承层次结构：

```
pydantic.BaseModel
    └── BaseAgent                    # 抽象基类
        ├── LlmAgent (Agent)         # LLM 驱动的智能 Agent
        ├── SequentialAgent          # 顺序编排
        ├── ParallelAgent            # 并行编排
        ├── LoopAgent                # 循环编排
        ├── LanggraphAgent           # LangGraph 集成
        └── RemoteA2aAgent           # 远程 A2A Agent
```

所有 Agent 都继承自 `pydantic.BaseModel`，这意味着每个 Agent 实例都是一个经过严格类型校验的数据对象。这个设计选择带来了几个重要优势：字段自动校验、JSON 序列化支持、以及不可变性（通过配置控制）。

## 3.2 BaseAgent 核心字段

```python
class BaseAgent(BaseModel):
    model_config = ConfigDict(
        arbitrary_types_allowed=True,
        extra='forbid',
    )

    name: str
    description: str = ''
    parent_agent: Optional[BaseAgent] = Field(default=None, init=False)
    sub_agents: list[BaseAgent] = Field(default_factory=list)
    before_agent_callback: Optional[BeforeAgentCallback] = None
    after_agent_callback: Optional[AfterAgentCallback] = None
```

几个关键设计决策值得注意：

- `extra='forbid'` 禁止传入未定义的字段，防止拼写错误导致的静默失败
- `parent_agent` 标记为 `init=False`，意味着它不能在构造函数中传入，而是在 `model_post_init` 中由框架自动设置
- `name` 必须是合法的 Python 标识符且不能为 `"user"`（保留给用户输入）

名称校验的实现如下：

```python
@field_validator('name', mode='after')
@classmethod
def validate_name(cls, value: str):
    if not value.isidentifier():
        raise ValueError(
            f'Found invalid agent name: `{value}`.'
            ' Agent name must be a valid identifier.'
        )
    if value == 'user':
        raise ValueError(
            "Agent name cannot be `user`. `user` is reserved."
        )
    return value
```

## 3.3 Agent 树结构

ADK 中的 Agent 形成一棵树。父子关系在构造时自动建立：

```python
@override
def model_post_init(self, __context: Any) -> None:
    self.__set_parent_agent_for_sub_agents()

def __set_parent_agent_for_sub_agents(self) -> BaseAgent:
    for sub_agent in self.sub_agents:
        if sub_agent.parent_agent is not None:
            raise ValueError(
                f'Agent `{sub_agent.name}` already has a parent agent'
            )
        sub_agent.parent_agent = self
    return self
```

这段代码确保了两个关键约束：（1）每个 Agent 只能有一个父节点；（2）同一个 Agent 实例不能被添加为两个不同 Agent 的子节点。如果需要在多个位置复用 Agent 逻辑，必须使用 `clone()` 方法创建副本。

树的导航通过以下方法实现：

```python
@property
def root_agent(self) -> BaseAgent:
    """沿 parent_agent 链向上，找到树的根节点"""
    root_agent = self
    while root_agent.parent_agent is not None:
        root_agent = root_agent.parent_agent
    return root_agent

def find_agent(self, name: str) -> Optional[BaseAgent]:
    """在自身及所有后代中查找指定名称的 Agent"""
    if self.name == name:
        return self
    return self.find_sub_agent(name)

def find_sub_agent(self, name: str) -> Optional[BaseAgent]:
    """递归遍历子树查找 Agent"""
    for sub_agent in self.sub_agents:
        if result := sub_agent.find_agent(name):
            return result
    return None
```

举一个实际的树结构示例：

```python
from google.adk import Agent
from google.adk.agents import SequentialAgent

researcher = Agent(name="researcher", model="gemini-2.0-flash", ...)
writer = Agent(name="writer", model="gemini-2.0-flash", ...)

pipeline = SequentialAgent(
    name="pipeline",
    sub_agents=[researcher, writer],
)
# 此时 researcher.parent_agent is pipeline  -> True
# pipeline.root_agent is pipeline            -> True
# researcher.root_agent is pipeline          -> True
```

## 3.4 Agent 生命周期

`BaseAgent` 的 `run_async` 方法是整个生命周期的入口。它被标记为 `@final`，子类不可覆盖：

```python
@final
async def run_async(
    self, parent_context: InvocationContext
) -> AsyncGenerator[Event, None]:
    with tracer.start_as_current_span(f'invoke_agent {self.name}') as span:
        # 1. 创建当前 Agent 的调用上下文
        ctx = self._create_invocation_context(parent_context)
        tracing.trace_agent_invocation(span, self, ctx)

        # 2. 执行 before_agent_callback
        if event := await self._handle_before_agent_callback(ctx):
            yield event
        if ctx.end_invocation:
            return

        # 3. 执行核心逻辑（子类实现）
        async with Aclosing(self._run_async_impl(ctx)) as agen:
            async for event in agen:
                yield event

        if ctx.end_invocation:
            return

        # 4. 执行 after_agent_callback
        if event := await self._handle_after_agent_callback(ctx):
            yield event
```

这是一个典型的模板方法模式。固定的骨架保证了：

1. **OpenTelemetry Span** 自动创建，为每次 Agent 调用提供追踪
2. **before_agent_callback** 在核心逻辑之前执行，可以拦截并替代整个 Agent 的运行
3. **_run_async_impl** 是子类的扩展点
4. **after_agent_callback** 在核心逻辑之后执行，可以追加额外响应

`run_live` 方法的结构与 `run_async` 完全对称，区别仅在于调用 `_run_live_impl` 替代 `_run_async_impl`。

## 3.5 回调机制详解

回调的类型定义揭示了其灵活性：

```python
_SingleAgentCallback: TypeAlias = Callable[
    [CallbackContext],
    Union[Awaitable[Optional[types.Content]], Optional[types.Content]],
]

BeforeAgentCallback: TypeAlias = Union[
    _SingleAgentCallback,
    list[_SingleAgentCallback],
]
```

这意味着：
- 回调可以是同步函数，也可以是异步函数（框架会自动检测并 `await`）
- 单个字段可以接受一个回调或一个回调列表
- 回调返回 `Content` 时会产生拦截效果；返回 `None` 则不拦截

`_handle_before_agent_callback` 的执行逻辑值得细看：

```python
async def _handle_before_agent_callback(self, ctx):
    callback_context = CallbackContext(ctx)

    # 先执行插件系统的回调
    content = await ctx.plugin_manager.run_before_agent_callback(
        agent=self, callback_context=callback_context
    )

    # 若插件未拦截，再执行 Agent 自身的回调
    if not content and self.canonical_before_agent_callbacks:
        for callback in self.canonical_before_agent_callbacks:
            content = callback(callback_context=callback_context)
            if inspect.isawaitable(content):
                content = await content
            if content:
                break  # 第一个返回非 None 的回调生效

    if content:
        ctx.end_invocation = True  # 标记终止，跳过核心逻辑
        return Event(...)

    # 即使没有拦截，回调中的状态变更也需要记录
    if callback_context.state.has_delta():
        return Event(...)

    return None
```

这里有两个精妙之处：插件系统的回调优先级高于 Agent 自身的回调；即使回调没有返回 Content（没有拦截），但修改了 `state`，也会产生一个状态变更事件。

## 3.6 Agent 克隆

`clone()` 方法实现了 Agent 的深拷贝，这在需要复用 Agent 配置时非常有用：

```python
def clone(self, update=None) -> SelfAgent:
    cloned_agent = self.model_copy(update=update)

    # 递归克隆子 Agent，避免共享引用
    cloned_agent.sub_agents = []
    for sub_agent in self.sub_agents:
        cloned_sub_agent = sub_agent.clone()
        cloned_sub_agent.parent_agent = cloned_agent
        cloned_agent.sub_agents.append(cloned_sub_agent)

    cloned_agent.parent_agent = None  # 断开与原父节点的关系
    return cloned_agent
```

克隆时会递归处理整个子树，确保克隆出的 Agent 树与原树完全独立。列表类型的字段也会进行浅拷贝，避免两棵树共享同一个可变列表对象。

## 3.7 抽象方法

`BaseAgent` 定义了两个需要子类实现的方法：

```python
async def _run_async_impl(
    self, ctx: InvocationContext
) -> AsyncGenerator[Event, None]:
    raise NotImplementedError(...)
    yield  # AsyncGenerator 要求至少有一个 yield 语句

async def _run_live_impl(
    self, ctx: InvocationContext
) -> AsyncGenerator[Event, None]:
    raise NotImplementedError(...)
    yield
```

注意这两个方法虽然 `raise NotImplementedError`，但后面紧跟一个 `yield` 语句。这是因为 Python 的异步生成器语法要求函数体内至少包含一个 `yield`，否则函数不会被识别为异步生成器。这是一个容易被忽略的语言细节。

## 3.8 小结

`BaseAgent` 通过模板方法模式和 Pydantic 数据模型，建立了一套清晰而严格的 Agent 基础架构。树形结构支撑了 Agent 的层次化组合，回调机制提供了无侵入的扩展能力，而 `@final` 装饰器保证了生命周期的一致性。理解了 `BaseAgent`，就掌握了 ADK 中所有 Agent 的共同基因。

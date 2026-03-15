---
title: 第10章 Runner 运行时
description: 深入分析 runners.py 和 flows/ 模块，涵盖 Runner 类、InvocationContext、事件循环和流程控制
---

# 第10章 Runner 运行时

如果 Agent 是 ADK 的大脑，那么 Runner 就是心脏——它驱动整个系统的执行节奏，将 Session、Agent 和 Model 连接成一个有机整体。本章深入 `runners.py` 的实现，揭示 ADK 运行时的核心机制。

## 10.1 Runner 类概览

`Runner` 是 ADK 的执行编排器，负责管理消息处理、事件生成和服务集成：

```python
class Runner:
    def __init__(
        self,
        *,
        agent: BaseAgent,
        app_name: str,
        artifact_service: Optional[BaseArtifactService] = None,
        session_service: BaseSessionService,
        memory_service: Optional[BaseMemoryService] = None,
        credential_service: Optional[BaseCredentialService] = None,
        plugin_manager: Optional[PluginManager] = None,
    ):
        self.agent = agent
        self.app_name = app_name
        self.artifact_service = artifact_service
        self.session_service = session_service
        self.memory_service = memory_service
        # ...
```

Runner 汇聚了 ADK 的所有核心服务：会话管理、Artifact 存储、长期记忆、认证凭据和插件系统。它是这些服务与 Agent 执行逻辑之间的胶水层。

## 10.2 三种执行模式

Runner 提供三种执行入口，适应不同的使用场景：

### run()：同步执行

```python
def run(self, *, user_id, session_id, new_message, ...) -> Generator[Event]:
    """用于本地测试和便捷调用"""
    q = queue.Queue()

    async def _invoke():
        async for event in self.run_async(...):
            q.put(event)
        q.put(None)  # 哨兵值，标记结束

    thread = threading.Thread(target=lambda: asyncio.run(_invoke()))
    thread.start()

    while True:
        event = q.get()
        if event is None:
            break
        yield event
    thread.join()
```

`run()` 是对 `run_async()` 的同步封装。它在后台线程中启动异步事件循环，通过 `queue.Queue` 实现线程间通信。哨兵值 `None` 标记事件流结束。这一设计让同步代码也能享受异步 Agent 的能力。

### run_async()：异步执行（核心）

```python
async def run_async(
    self,
    *,
    user_id: str,
    session_id: str,
    new_message: Optional[Content] = None,
    run_config: Optional[RunConfig] = None,
) -> AsyncGenerator[Event, None]:
```

这是 Runner 的核心执行路径，完整的工作流程如下：

**第一阶段：会话准备**

```python
# 获取或创建 Session
session = await self._get_or_create_session(
    app_name=self.app_name,
    user_id=user_id,
    session_id=session_id,
)
```

**第二阶段：调用上下文创建**

```python
# 确定要运行的 Agent（可能是恢复之前的子 Agent）
agent_to_run = self._find_agent_to_run(session)

# 创建 InvocationContext
ctx = self._new_invocation_context(
    session=session,
    agent=agent_to_run,
    run_config=run_config,
)
```

**第三阶段：Agent 执行与事件处理**

```python
# 通过插件管道执行 Agent
async for event in self._exec_with_plugin(ctx):
    # 过滤：跳过不应持久化的事件
    if self._should_append_event(event):
        await self.session_service.append_event(session, event)
    yield event

# 可选：事件压缩
if compaction_config:
    await self._run_compaction_for_sliding_window(session)
```

### run_live()：实时双向流

```python
async def run_live(self, *, user_id, session_id,
                   live_request_queue, run_config=None):
    """用于原生音频模型的实时交互"""
```

`run_live` 面向实时音视频场景，与 `run_async` 的关键差异：

- 需要 `LiveRequestQueue` 接收实时输入流
- 默认响应模态设为 `['AUDIO']`
- 实现了转录缓冲逻辑，避免函数调用与语音转录的时序冲突
- 不会将包含 `inline_data` 的音频事件写入 Session（数据量过大）

## 10.3 InvocationContext：执行容器

`InvocationContext` 是每次 Agent 调用的上下文容器，承载了执行所需的全部信息：

```python
class InvocationContext:
    invocation_id: str          # 唯一调用标识
    session: Session            # 当前会话
    agent: BaseAgent            # 当前执行的 Agent
    user_content: Content       # 用户输入
    run_config: RunConfig       # 运行配置

    # 服务引用
    artifact_service: Optional[BaseArtifactService]
    session_service: BaseSessionService
    memory_service: Optional[BaseMemoryService]
    credential_service: Optional[BaseCredentialService]

    # 插件和可恢复性
    plugin_manager: Optional[PluginManager]
    resumability_config: Optional[ResumabilityConfig]
```

`InvocationContext` 的设计遵循"不可变容器"理念——创建后，它作为只读上下文在整个调用链中传递，Agent、Flow、Tool 都通过它访问所需的服务和状态。

## 10.4 Agent 路由：找到正确的执行者

Runner 在每次调用时需要决定**由哪个 Agent 来处理请求**。`_find_agent_to_run()` 方法实现了这一路由逻辑：

```python
def _find_agent_to_run(self, session: Session) -> BaseAgent:
    # 检查 Session 最后一个事件的 transfer_to_agent 动作
    if session.events:
        last_event = session.events[-1]
        if last_event.actions and last_event.actions.transfer_to_agent:
            target = self.agent.find_agent(
                last_event.actions.transfer_to_agent
            )
            if target:
                return target
    return self.agent  # 默认使用根 Agent
```

当之前的交互中发生了 Agent 转移，Runner 会自动恢复到目标 Agent 继续执行。这使得多轮对话中的 Agent 切换具有持久性。

## 10.5 插件管道

Runner 通过 `_exec_with_plugin()` 将 Agent 执行包裹在插件管道中：

```python
async def _exec_with_plugin(self, ctx):
    # Before 回调：允许插件拦截或修改执行
    before_result = await plugin_manager.run_before_callbacks(ctx)
    if before_result:
        yield before_result  # 插件直接返回结果，跳过 Agent
        return

    # 核心执行
    async for event in agent.run_async(ctx):
        yield event

    # After 回调：后处理
    await plugin_manager.run_after_callbacks(ctx)
```

插件的 `before` 回调可以实现缓存命中、权限拦截等短路逻辑，`after` 回调则适合日志记录、指标采集等后处理任务。

## 10.6 消息追加与 Artifact 处理

`_append_new_message_to_session()` 处理用户输入的写入，同时管理 Artifact：

```python
async def _append_new_message_to_session(self, session, new_message, ctx):
    # 检查消息中是否包含二进制数据（图片等）
    for part in new_message.parts:
        if part.inline_data:
            # 将二进制数据保存为 Artifact
            version = await self.artifact_service.save_artifact(
                app_name=..., user_id=...,
                session_id=..., filename=...,
                artifact=part,
            )
            # 替换为 Artifact 引用，减少 Session 存储压力

    # 创建用户事件并追加到 Session
    event = Event(author="user", content=new_message)
    await self.session_service.append_event(session, event)
```

这一设计巧妙地将大尺寸二进制数据从 Session 事件流中剥离，通过 Artifact 服务独立存储，同时在事件中保留引用。

## 10.7 调用恢复机制

ADK 支持中断后恢复执行：

```python
# 新调用
async def _setup_context_for_new_invocation(self, ctx, new_message):
    await self._append_new_message_to_session(...)
    # 正常的初始化流程

# 恢复调用
async def _setup_context_for_resumed_invocation(self, ctx):
    # 从 Session 事件中重建执行状态
    # 恢复 Agent 状态（通过 event.actions.agent_state）
    # 继续从中断点执行
```

当 `invocation_id` 指向一个已存在的调用时，Runner 进入恢复模式。它从 Session 的事件历史中重建上下文，使 Agent 能从中断点继续执行——这对长运行工具和需要人工确认的场景至关重要。

## 10.8 InMemoryRunner：测试利器

`InMemoryRunner` 是 Runner 的便捷子类，自动配置内存实现的所有服务：

```python
class InMemoryRunner(Runner):
    def __init__(self, agent, *, app_name='InMemoryRunner'):
        super().__init__(
            agent=agent,
            app_name=app_name,
            session_service=InMemorySessionService(),
            artifact_service=InMemoryArtifactService(),
            memory_service=InMemoryMemoryService(),
        )
```

它是快速原型验证和单元测试的理想选择，开发者无需配置任何外部依赖即可运行完整的 Agent 系统。

## 10.9 资源管理

Runner 实现了异步上下文管理器，确保资源的正确释放：

```python
class Runner:
    async def close(self):
        # 关闭所有工具集（超时保护 10 秒）
        for toolset in self.agent.toolsets:
            try:
                await asyncio.wait_for(toolset.close(), timeout=10)
            except asyncio.TimeoutError:
                pass
        # 关闭插件
        if self.plugin_manager:
            await self.plugin_manager.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.close()
```

超时保护机制防止了 MCP 工具或其他外部连接的关闭操作阻塞整个系统。

## 10.10 小结

Runner 是 ADK 的运行时引擎，它的设计体现了几个关键原则：

1. **三模式统一**：`run`、`run_async`、`run_live` 覆盖同步、异步、实时三种场景，核心逻辑复用
2. **上下文封装**：`InvocationContext` 将执行所需的一切打包为不可变容器，简化了组件间的依赖传递
3. **插件管道**：Before/After 回调提供了非侵入式的扩展能力
4. **可恢复性**：支持中断后恢复执行，适应复杂的工作流场景
5. **资源安全**：异步上下文管理器和超时保护确保了系统的健壮性

理解 Runner 的工作原理，就掌握了 ADK 从接收用户输入到产出 Agent 响应的完整链路。

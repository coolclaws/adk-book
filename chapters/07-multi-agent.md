---
title: 第7章 多 Agent 协作
description: 深入分析 ADK 的多 Agent 编排机制，包括 Agent 转移、委托模式、AgentTool 和流程执行
---

# 第7章 多 Agent 协作

在真实的 AI 应用场景中，单一 Agent 往往无法胜任所有任务。Google ADK 从架构层面提供了完善的多 Agent 协作机制，允许开发者构建层次化的 Agent 树，通过转移（transfer）、委托（delegation）和工具封装（AgentTool）等模式实现灵活的任务路由。

## 7.1 Agent 树与父子关系

ADK 的多 Agent 体系建立在树形结构之上。`BaseAgent` 通过 `sub_agents` 字段定义子 Agent 列表，同时维护一个 `parent_agent` 反向引用：

```python
class BaseAgent(BaseModel):
    parent_agent: Optional[BaseAgent] = Field(default=None, exclude=True)
    sub_agents: list[BaseAgent] = Field(default_factory=list)
```

框架有一个重要约束：**同一个 Agent 实例只能作为子 Agent 被添加一次**。如果需要在多处使用同一逻辑，必须创建独立的实例。这一设计保证了树形结构的唯一性，避免了循环引用和状态混乱。

通过 `root_agent` 属性，任何节点都可以沿 `parent_agent` 链向上遍历到根 Agent。`find_agent(name)` 方法则支持在整棵树中按名称查找目标 Agent：

```python
@property
def root_agent(self) -> BaseAgent:
    agent = self
    while agent.parent_agent:
        agent = agent.parent_agent
    return agent

def find_agent(self, name: str) -> Optional[BaseAgent]:
    if self.name == name:
        return self
    for sub_agent in self.sub_agents:
        result = sub_agent.find_agent(name)
        if result:
            return result
    return None
```

## 7.2 Agent 转移机制

Agent 转移（transfer）是 ADK 多 Agent 协作的核心模式。当 LLM Agent 判断当前任务更适合由另一个 Agent 处理时，它会通过调用 `transfer_to_agent` 函数将控制权转移。

### 转移目标的解析

`flows/llm_flows/agent_transfer.py` 中的 `_get_transfer_targets()` 函数负责构建可转移的目标列表：

```python
def _get_transfer_targets(agent: LlmAgent) -> list[BaseAgent]:
    targets = list(agent.sub_agents)  # 子 Agent
    if not agent.disallow_transfer_to_parent and agent.parent_agent:
        targets.append(agent.parent_agent)  # 父 Agent
    if not agent.disallow_transfer_to_peers and agent.parent_agent:
        for sibling in agent.parent_agent.sub_agents:
            if sibling is not agent:
                targets.append(sibling)  # 兄弟 Agent
    return targets
```

转移方向涵盖三种：**向下**（到子 Agent）、**向上**（到父 Agent）、**平行**（到兄弟 Agent）。开发者可以通过 `disallow_transfer_to_parent` 和 `disallow_transfer_to_peers` 精细控制转移策略。

### 转移指令的生成

框架会自动为 LLM 生成转移指令，告知可用的 Agent 及其描述：

```python
def _build_transfer_instruction_body(targets, tool_name):
    # 列出所有可转移 Agent 的名称和描述
    # 指示 LLM："如果其他 Agent 更适合回答问题，调用 transfer_to_agent 函数"
```

这段指令会被注入到 LLM 的系统提示中，使模型能够根据 Agent 描述做出智能路由决策。

### 转移的执行

在 `BaseLlmFlow` 的事件处理循环中，当检测到函数响应包含 `transfer_to_agent` 动作时：

```python
# 伪代码展示转移流程
if event.actions.transfer_to_agent:
    target = find_agent(event.actions.transfer_to_agent)
    # 关闭当前 LLM 连接
    # 递归调用目标 Agent 的 run_async()
    async for child_event in target.run_async(ctx):
        yield child_event  # 将子 Agent 事件向上传递
```

整个转移过程对调用方透明——事件流无缝衔接，用户感知不到 Agent 切换。

## 7.3 Flow 的选择与执行

`LlmAgent` 根据自身配置自动选择执行流（Flow）：

```python
@property
def _llm_flow(self):
    if (self.disallow_transfer_to_parent
        and self.disallow_transfer_to_peers
        and not self.sub_agents):
        return SingleFlow()   # 无需转移的简单流
    return AutoFlow()         # 支持转移的自动流
```

`SingleFlow` 适用于独立 Agent，执行逻辑更简单直接。`AutoFlow` 则注入转移工具和指令，支持完整的多 Agent 协作。

### 流的执行循环

`BaseLlmFlow.run_async()` 实现了核心的事件驱动循环：

```python
async def run_async(self, ctx: InvocationContext):
    while True:
        # 1. 预处理：解析工具、处理认证
        # 2. 调用 LLM，获取响应
        # 3. 后处理：执行函数调用、处理转移
        # 4. 如果是最终响应或部分事件，终止循环
        if event.is_final_response():
            break
```

每一轮循环代表一次 LLM 交互。如果 LLM 返回函数调用，框架执行函数并将结果反馈给 LLM，直到获得最终文本响应。

## 7.4 AgentTool：将 Agent 封装为工具

除了转移模式，ADK 还提供 `AgentTool`——一种将整个 Agent 封装为可调用工具的机制：

```python
class AgentTool(BaseTool):
    agent: BaseAgent
    skip_summarization: bool = False

    async def run_async(self, args, tool_context):
        # 1. 将输入参数转换为 Content 对象
        content = self._convert_args_to_content(args)
        # 2. 创建独立的 Runner 和 Session
        runner = Runner(agent=self.agent, ...)
        # 3. 异步执行 Agent 并收集输出
        async for event in runner.run_async(...):
            collect_output(event)
        # 4. 返回结构化或文本结果
        return merged_output
```

**AgentTool 与 transfer 的关键区别**：转移是将控制权完全交给目标 Agent，而 AgentTool 在独立的 Session 和上下文中运行被封装的 Agent，执行完毕后将结果返回给调用方。这类似于函数调用与进程切换的区别——AgentTool 更像是"咨询专家意见"，而 transfer 更像是"交接任务"。

AgentTool 还支持输入/输出 Schema 验证，确保 Agent 间的数据契约：

```python
def _get_declaration(self):
    declaration = FunctionDeclaration(
        name=self.agent.name,
        description=self.agent.description,
    )
    if self.agent.input_schema:
        declaration.parameters = self.agent.input_schema
    if self.agent.output_schema:
        declaration.response = self.agent.output_schema
    return declaration
```

## 7.5 回调与插件的协作角色

在多 Agent 协作中，回调机制提供了关键的控制点：

```python
before_agent_callback: Optional[BeforeAgentCallback] = None
after_agent_callback: Optional[AfterAgentCallback] = None
```

`before_agent_callback` 在 Agent 执行前触发，可以返回内容来**完全跳过** Agent 的执行——这是实现条件路由、权限检查和缓存命中的理想位置。`after_agent_callback` 则在执行后触发，适合日志记录、结果后处理等场景。

插件管理器（PluginManager）进一步扩展了这一机制，允许在全局层面注册回调，影响所有 Agent 的行为。

## 7.6 实践：构建多 Agent 系统

综合以上机制，一个典型的多 Agent 系统如下所示：

```python
researcher = LlmAgent(
    name="researcher",
    description="擅长搜索和分析信息",
    tools=[search_tool],
)

writer = LlmAgent(
    name="writer",
    description="擅长撰写文章和报告",
    tools=[write_tool],
)

coordinator = LlmAgent(
    name="coordinator",
    description="协调研究员和写手完成任务",
    sub_agents=[researcher, writer],
)
```

协调者 Agent 会根据用户请求，通过 `transfer_to_agent` 自动将任务路由到研究员或写手。每个 Agent 完成任务后可以通过 `escalate` 动作返回给上级 Agent，形成完整的任务闭环。

## 7.7 小结

ADK 的多 Agent 协作体系体现了"约定优于配置"的设计理念：通过声明 Agent 树结构和描述信息，框架自动生成转移指令，由 LLM 智能决策路由方向。`AgentTool` 提供了更轻量的协作方式，适合不需要完整上下文切换的场景。Flow 机制则在底层驱动整个事件循环，确保多 Agent 交互的流畅性和一致性。

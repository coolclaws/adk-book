---
title: 第4章 LLM Agent
description: 解析 LlmAgent 的指令构建、模型调用、工具绑定与 Agent 转移机制
---

# 第4章 LLM Agent

## 4.1 LlmAgent 概览

`LlmAgent` 是 ADK 中使用频率最高的 Agent 类型，也是包的顶级导出：

```python
# google/adk/__init__.py
from .agents.llm_agent import Agent  # Agent 就是 LlmAgent 的别名

# google/adk/agents/llm_agent.py 末尾
Agent: TypeAlias = LlmAgent
```

`LlmAgent` 继承自 `BaseAgent`，在其基础上增加了 LLM 交互所需的全部能力：模型选择、指令配置、工具绑定、输入输出 Schema、以及丰富的回调钩子。

## 4.2 核心字段

```python
class LlmAgent(BaseAgent):
    model: Union[str, BaseLlm] = ''
    instruction: Union[str, InstructionProvider] = ''
    global_instruction: Union[str, InstructionProvider] = ''
    static_instruction: Optional[types.ContentUnion] = None
    tools: list[ToolUnion] = Field(default_factory=list)
    generate_content_config: Optional[types.GenerateContentConfig] = None

    # Agent 转移控制
    disallow_transfer_to_parent: bool = False
    disallow_transfer_to_peers: bool = False

    # 内容控制
    include_contents: Literal['default', 'none'] = 'default'

    # 输入/输出 Schema
    input_schema: Optional[type[BaseModel]] = None
    output_schema: Optional[type[BaseModel]] = None
    output_key: Optional[str] = None

    # 高级特性
    planner: Optional[BasePlanner] = None
    code_executor: Optional[BaseCodeExecutor] = None

    # 回调系列
    before_model_callback: Optional[BeforeModelCallback] = None
    after_model_callback: Optional[AfterModelCallback] = None
    before_tool_callback: Optional[BeforeToolCallback] = None
    after_tool_callback: Optional[AfterToolCallback] = None
    on_tool_error_callback: Optional[OnToolErrorCallback] = None
```

## 4.3 模型选择与继承

`model` 字段支持两种形式：字符串标识符或 `BaseLlm` 实例。当 `model` 为空时，Agent 会沿着父链向上查找最近的 `LlmAgent` 并继承其模型配置：

```python
@property
def canonical_model(self) -> BaseLlm:
    if isinstance(self.model, BaseLlm):
        return self.model
    elif self.model:  # 非空字符串
        return LLMRegistry.new_llm(self.model)
    else:  # 空字符串，从祖先继承
        ancestor_agent = self.parent_agent
        while ancestor_agent is not None:
            if isinstance(ancestor_agent, LlmAgent):
                return ancestor_agent.canonical_model
            ancestor_agent = ancestor_agent.parent_agent
        raise ValueError(f'No model found for {self.name}.')
```

这种设计允许在 Agent 树的根节点统一设置模型，子 Agent 自动继承，减少了重复配置：

```python
root = Agent(name="root", model="gemini-2.0-flash", sub_agents=[
    Agent(name="child_a", ...),   # 自动继承 gemini-2.0-flash
    Agent(name="child_b", model="gemini-2.5-pro", ...),  # 覆盖
])
```

## 4.4 指令系统

LlmAgent 提供了三层指令体系：

### static_instruction —— 静态指令

不经过任何处理，直接作为 system instruction 发送给模型。支持富文本内容（文件、图片等）。其核心用途是配合上下文缓存（Context Caching）优化性能——静态内容可以被模型提供商缓存，避免重复处理。

### instruction —— 动态指令

支持字符串或 `InstructionProvider` 函数。字符串中可以包含 `{variable_name}` 占位符，运行时从 session state 中自动替换：

```python
async def canonical_instruction(self, ctx: ReadonlyContext) -> tuple[str, bool]:
    if isinstance(self.instruction, str):
        return self.instruction, False  # 需要状态注入
    else:
        instruction = self.instruction(ctx)
        if inspect.isawaitable(instruction):
            instruction = await instruction
        return instruction, True  # 跳过状态注入

# 用法示例
agent = Agent(
    name="greeter",
    model="gemini-2.0-flash",
    instruction="用{language}回答用户的问题。你的名字是{agent_name}。",
)
# session.state["language"] = "中文"
# session.state["agent_name"] = "小助手"
```

当 `static_instruction` 已设置时，`instruction` 的内容不再作为 system instruction，而是作为 user content 附加到请求中。这种分离设计使得静态部分可以享受缓存优化。

### global_instruction —— 全局指令

作用于整个 Agent 树的指令，仅根 Agent 的 `global_instruction` 生效。该字段已被标记为 deprecated，推荐使用 `GlobalInstructionPlugin` 替代。

## 4.5 工具绑定

`tools` 字段接受三种类型的元素：

```python
ToolUnion: TypeAlias = Union[Callable, BaseTool, BaseToolset]
```

- **Callable**：普通 Python 函数，自动包装为 `FunctionTool`
- **BaseTool**：已实例化的工具对象
- **BaseToolset**：工具集合，运行时动态展开为多个工具

解析逻辑在 `canonical_tools` 方法中：

```python
async def canonical_tools(self, ctx=None) -> list[BaseTool]:
    resolved_tools = []
    multiple_tools = len(self.tools) > 1
    for tool_union in self.tools:
        resolved_tools.extend(
            await _convert_tool_union_to_tools(
                tool_union, ctx, self.model, multiple_tools
            )
        )
    return resolved_tools
```

`_convert_tool_union_to_tools` 中有一个有趣的细节：当存在多个工具时，Google Search 等内置工具会被自动替换为等效的 Agent 工具包装，因为 Gemini API 限制内置工具不能与自定义函数工具同时使用。

## 4.6 回调钩子

LlmAgent 在 BaseAgent 的 `before/after_agent_callback` 基础上，新增了三组回调：

### before_model_callback / after_model_callback

```python
_SingleBeforeModelCallback: TypeAlias = Callable[
    [CallbackContext, LlmRequest],
    Union[Awaitable[Optional[LlmResponse]], Optional[LlmResponse]],
]

_SingleAfterModelCallback: TypeAlias = Callable[
    [CallbackContext, LlmResponse],
    Union[Awaitable[Optional[LlmResponse]], Optional[LlmResponse]],
]
```

`before_model_callback` 可以修改 `LlmRequest`（例如注入额外的上下文），也可以直接返回 `LlmResponse` 来短路模型调用——这对缓存、mock 测试非常有用。

`after_model_callback` 可以对模型响应进行后处理或完全替换。

### before_tool_callback / after_tool_callback / on_tool_error_callback

```python
_SingleBeforeToolCallback: TypeAlias = Callable[
    [BaseTool, dict[str, Any], ToolContext],
    Union[Awaitable[Optional[dict]], Optional[dict]],
]
```

工具回调接收具体的工具对象和参数，`before_tool_callback` 返回非 None 时会跳过实际工具执行。`on_tool_error_callback` 提供了优雅的错误处理入口。

## 4.7 核心运行逻辑

`LlmAgent._run_async_impl` 的核心流程：

```python
@override
async def _run_async_impl(self, ctx):
    # 1. 检查是否需要恢复之前暂停的子 Agent
    agent_state = self._load_agent_state(ctx, BaseAgentState)
    if agent_state is not None:
        if agent_to_transfer := self._get_subagent_to_resume(ctx):
            async with Aclosing(agent_to_transfer.run_async(ctx)) as agen:
                async for event in agen:
                    yield event
            return

    # 2. 委托给 LLM Flow 执行
    async with Aclosing(self._llm_flow.run_async(ctx)) as agen:
        async for event in agen:
            self.__maybe_save_output_to_state(event)
            yield event
```

`_llm_flow` 属性根据 Agent 配置选择合适的 Flow：

```python
@property
def _llm_flow(self) -> BaseLlmFlow:
    if (self.disallow_transfer_to_parent
        and self.disallow_transfer_to_peers
        and not self.sub_agents):
        return SingleFlow()   # 无需 Agent 转移，单次调用即可
    else:
        return AutoFlow()     # 完整的自动编排流程
```

`SingleFlow` 适用于"孤立" Agent——不与其他 Agent 交互，只需调用模型并返回结果。`AutoFlow` 则处理完整的多轮对话循环，包括工具调用和 Agent 转移。

## 4.8 Agent 转移机制

`transfer_to_agent` 是 ADK 中 Agent 间动态协作的核心机制。当 `AutoFlow` 将可转移的 Agent 列表作为工具声明注入到 LLM 请求中时，模型可以选择调用 `transfer_to_agent` 函数来将控制权移交给另一个 Agent。

```python
def __get_transfer_to_agent_or_none(self, event, from_agent):
    function_responses = event.get_function_responses()
    for function_response in function_responses:
        if (function_response.name == 'transfer_to_agent'
            and event.author == from_agent
            and event.actions.transfer_to_agent != from_agent):
            return self.__get_agent_to_run(event.actions.transfer_to_agent)
    return None
```

通过 `disallow_transfer_to_parent` 和 `disallow_transfer_to_peers` 两个标志位，可以精细控制每个 Agent 的转移权限。

## 4.9 output_key 与状态存储

`output_key` 提供了一种将 Agent 输出自动写入 session state 的机制：

```python
def __maybe_save_output_to_state(self, event):
    if (self.output_key
        and event.is_final_response()
        and event.content and event.content.parts):
        result = ''.join(
            part.text for part in event.content.parts
            if part.text and not part.thought
        )
        if self.output_schema:
            result = self.output_schema.model_validate_json(result).model_dump(
                exclude_none=True
            )
        event.actions.state_delta[self.output_key] = result
```

这在工作流 Agent 中特别有用——上游 Agent 通过 `output_key` 将结果写入 state，下游 Agent 通过 `instruction` 中的占位符 `{key_name}` 读取。

## 4.10 配置校验

`LlmAgent` 对 `generate_content_config` 进行了严格校验，防止用户绕过框架的抽象层：

```python
@field_validator('generate_content_config', mode='after')
@classmethod
def validate_generate_content_config(cls, config):
    if config:
        if config.thinking_config:
            raise ValueError('Thinking config should be set via LlmAgent.planner.')
        if config.tools:
            raise ValueError('All tools must be set via LlmAgent.tools.')
        if config.system_instruction:
            raise ValueError('System instruction must be set via LlmAgent.instruction.')
        if config.response_schema:
            raise ValueError('Response schema must be set via LlmAgent.output_schema.')
    return config or types.GenerateContentConfig()
```

这些校验确保了所有关键配置都通过 LlmAgent 的专用字段设置，保持了 API 的一致性和可预测性。

## 4.11 小结

`LlmAgent` 是 ADK 的核心力量。它将模型调用、工具执行、Agent 转移、指令模板、输出存储等能力整合在一个声明式的配置接口中。通过 `canonical_model` 的继承机制、`_llm_flow` 的策略选择、以及五组回调钩子，`LlmAgent` 既提供了开箱即用的便利性，又保留了深度定制的可能性。

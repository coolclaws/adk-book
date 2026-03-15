---
title: 第18章 设计哲学
description: 综合分析 ADK 源码中的设计模式与架构决策，提炼框架设计的核心哲学
---

# 第18章 设计哲学

经过前面十七章对 ADK 源码的逐层拆解，我们已经看到了大量的设计决策。本章将退后一步，从全局视角审视这些决策背后的统一哲学，分析它们之间的内在联系，并与其他 Agent 框架进行对比，最后提炼出对框架设计者的启示。

## 18.1 组合优于继承

ADK 最显著的设计特征是对组合模式的坚定偏好。Agent 之间的关系是组合而非继承——`SequentialAgent` 持有一个 Agent 列表，`LoopAgent` 包装一个子 Agent，`LlmAgent` 的工具列表中可以嵌套 Agent 工具。整个系统形成的是一棵树而非一条继承链。

```python
# ADK 的组合方式
root = LlmAgent(
    sub_agents=[
        SequentialAgent(sub_agents=[agent_a, agent_b]),
        LoopAgent(sub_agent=agent_c, max_iterations=3),
    ],
    tools=[AgentTool(agent=search_agent)],
)
```

这种选择带来了深远的影响。首先，每种 Agent 类型的职责极其单一——`SequentialAgent` 只管顺序执行，`LlmAgent` 只管与模型交互，代码的认知负担大幅降低。其次，新的编排模式可以通过新增组合器实现，无需修改已有代码。最后，Agent 树的结构在运行时是可观察的——CLI 的 `agent_graph` 功能正是利用了这一点来可视化 Agent 拓扑。

与之对比，LangChain 的 Agent 设计更偏向继承和 mixin 模式，而 CrewAI 则使用角色声明式配置。ADK 的组合方式在灵活性和可理解性之间找到了一个好的平衡点。

## 18.2 协议导向的设计

ADK 大量使用了抽象基类和协议（Protocol）来定义组件间的契约，而不是依赖具体实现：

```python
# 服务层的抽象
class BaseSessionService(ABC): ...
class BaseArtifactService(ABC): ...
class BaseMemoryService(ABC): ...

# 模型层的抽象
class BaseLlm(BaseModel):
    @abstractmethod
    async def generate_content_async(self, ...): ...

# 工具层的抽象
class BaseTool:
    async def process_llm_request(self, ...): ...
    async def run_async(self, ...): ...
```

这些抽象形成了框架的「骨架」，而具体实现（`InMemorySessionService`、`DatabaseSessionService`、`Gemini`、`LiteLlm`）是可替换的「器官」。Runner 持有的是抽象引用，它不知道也不需要知道会话数据存储在内存中还是 PostgreSQL 中。

这种设计的关键优势在于测试和扩展。单元测试可以注入内存实现快速运行，生产环境可以切换到持久化实现。第三方开发者可以实现自定义的服务后端而不触及框架核心。

## 18.3 异步优先的架构

ADK 从底层到上层全面采用了异步编程模型：

```python
# 模型调用是异步的
async def generate_content_async(self, ...) -> AsyncGenerator[LlmResponse, None]: ...

# 工具执行是异步的
async def run_async(self, *, args, tool_context) -> Any: ...

# Agent 运行是异步的
async def _run_async_impl(self, ctx) -> AsyncGenerator[Event, None]: ...

# Runner 入口是异步的
async def run_async(self, ...) -> AsyncGenerator[Event, None]: ...
```

选择 `AsyncGenerator` 而非 `list` 作为返回类型是一个深思熟虑的决定。生成器（generator）允许流式处理——每个事件在产生时就可以被上层消费，无需等待完整执行结束。这对于实时 UI 更新、SSE 推送、长时间运行的 Agent 任务等场景至关重要。

同时 ADK 也通过 `Runner.run()` 提供了同步包装，它在内部创建事件循环并收集所有事件。这种「异步为核心，同步为便利」的策略避免了在同步和异步实现之间维护两套代码的困境。

## 18.4 回调系统的克制

ADK 的回调系统（`before_agent_callback`、`after_agent_callback`、`before_model_callback`、`after_model_callback`、`before_tool_callback`、`after_tool_callback`）设计得克制而有力。每个回调点都精确对应一个清晰的生命周期阶段，而不是提供一个笼统的「中间件」管道。

关键的设计是回调可以通过返回值**中断正常流程**：

```python
# before_model_callback 可以返回 LlmResponse 来跳过模型调用
if response := await before_model_callback(request):
    yield response  # 直接使用回调结果，不调用模型
    return

# before_tool_callback 可以返回结果来跳过工具执行
```

这种「可中断」的回调设计支撑了缓存、mock 测试、安全拦截等高级模式，而不需要引入独立的中间件概念。插件系统（Plugin）构建在回调之上，提供了更结构化的扩展方式。

## 18.5 Pydantic 作为基础设施

ADK 全面拥抱 Pydantic v2 作为数据建模基础设施。从 Agent 配置到事件数据、从 LLM 请求到评估结果，几乎所有数据结构都继承自 `BaseModel`：

```python
class BaseLlm(BaseModel): ...
class LlmRequest(BaseModel): ...
class LlmResponse(BaseModel): ...
class Event(BaseModel): ...
class EvalCase(EvalBaseModel): ...
class App(BaseModel): ...
```

这带来了三个系统性收益。**自动验证**：Pydantic 在数据创建时自动校验字段类型和约束，将错误前移到数据入口点。**序列化一致性**：所有数据对象都可以通过 `model_dump_json()` 序列化、通过 `model_validate_json()` 反序列化，这让持久化、网络传输、日志记录变得统一。**IDE 友好**：强类型定义提供了优秀的自动补全和类型检查体验。

不过这也带来了一个权衡：Pydantic 的 `BaseModel` 有比普通 Python 类更高的实例化开销。ADK 通过 `ConfigDict(arbitrary_types_allowed=True)` 放宽了类型约束，在灵活性和严格性之间做了务实的折中。

## 18.6 以 Gemini 为中心的类型系统

ADK 做了一个有意为之的选择：内部类型系统完全基于 `google.genai.types`。`Content`、`Part`、`FunctionCall`、`FunctionResponse`、`GenerateContentConfig` 这些类型贯穿整个框架，从 Agent 到 Runner，从 Flow 到 Event。

对于非 Gemini 模型（Claude、GPT），转换责任落在模型集成层：

```python
# 在 LiteLlm 中
def _content_to_message_param(content: types.Content) -> Message:
    """将 google.genai Content 转换为 OpenAI 格式"""
    ...

# 在 Claude 中
def part_to_message_block(part: types.Part) -> anthropic_types.ContentBlock:
    """将 google.genai Part 转换为 Anthropic 格式"""
    ...
```

这个决策的利弊很清楚。**好处**是框架内部只需处理一种类型系统，代码的一致性和可维护性大幅提升。**代价**是集成非 Google 模型时需要额外的转换层，且某些模型的独有能力可能难以通过 Google 的类型系统表达。这是一个典型的「一致性 vs 通用性」权衡，ADK 选择了一致性。

## 18.7 渐进式复杂度

ADK 的 API 设计遵循「简单事情简单做，复杂事情可能做」的原则：

```python
# 最简单的 Agent
agent = LlmAgent(name="helper", model="gemini-2.5-flash")

# 添加工具
agent = LlmAgent(name="helper", model="gemini-2.5-flash", tools=[my_tool])

# 添加回调
agent = LlmAgent(..., before_model_callback=my_guard)

# 完整配置
app = App(
    name="my_app",
    root_agent=agent,
    plugins=[my_plugin],
    events_compaction_config=EventsCompactionConfig(...),
    resumability_config=ResumabilityConfig(is_resumable=True),
)
```

每一级的复杂度增加都是可选的，且只在需要时引入。模型可以是一个字符串，也可以是完全配置的 `Gemini()` 实例。部署可以用 `adk run` 快速测试，也可以构建完整的 Docker 容器。这种渐进式设计降低了入门门槛，同时不限制高级用户的能力。

## 18.8 可观测性内建

ADK 将可观测性视为一等公民，而非事后附加。OpenTelemetry 的 tracing 集成贯穿了 Agent 执行、模型调用、工具执行的每一层。Event 系统本身就是一个审计日志——每个事件都包含作者、时间戳、内容和操作，完整记录了 Agent 的决策过程。

这种设计认知源于 AI Agent 的根本特性：它们的行为是不确定的。传统软件可以通过单元测试覆盖大部分行为路径，而 Agent 的行为空间是开放的。因此，生产环境中的可观测性——能够事后回溯 Agent 做了什么决策、调用了哪些工具、获得了什么结果——比传统软件更为关键。

## 18.9 与其他框架的对比

**LangChain** 提供了丰富的组件生态，但其链式（Chain）抽象和多层回调系统增加了认知复杂度。ADK 选择了更扁平的组合模型。

**AutoGen** 强调多 Agent 对话，Agent 之间通过消息直接通信。ADK 的 Agent 通过委托（delegation）和工具调用间接协作，控制流更加明确。

**CrewAI** 使用角色和任务的声明式配置，入门更简单但灵活性有限。ADK 在命令式和声明式之间取得了平衡——Agent 用代码定义，但配置用声明式结构。

ADK 的独特定位在于它是「Google AI 生态的原生框架」——与 Gemini 模型、Vertex AI 平台、Google Cloud 服务的集成是一等公民。

## 18.10 对框架设计者的启示

从 ADK 的源码中，我们可以提炼出几条通用的框架设计原则：

**定义清晰的扩展点。** ADK 通过抽象基类和回调函数定义了精确的扩展边界。用户知道在哪里可以定制行为（实现 BaseLlm、注册工具、添加回调），在哪里不需要（Runner 的内部调度逻辑）。

**让数据流可见。** Event 系统使得 Agent 的整个执行过程变成了一个可观察的事件流。这不仅服务于调试，更是评估、监控和审计的基础。

**选择一个标准，坚持到底。** ADK 选择了 `google.genai.types` 作为内部类型系统并贯彻始终。这种一致性的价值往往被低估——它消除了团队内部关于「用哪种格式」的争论，降低了新成员的学习成本。

**为生产环境而设计。** 从第一天起就考虑可观测性、可恢复性、可测试性，而不是作为事后补丁。ADK 的 telemetry 集成、评估框架和断点恢复能力都体现了这一点。

**保持核心精简。** ADK 的核心循环——Runner 调度 Agent，Agent 通过 Flow 与 LLM 交互，产生 Event——是非常精简的。所有的复杂性都通过组合和插件机制在核心之外叠加。这让框架在快速演进时能够保持内核的稳定性。

这些原则不仅适用于 AI Agent 框架，它们是任何开发者平台或基础设施软件都可以借鉴的设计智慧。ADK 作为一个相对年轻的项目，其源码中展现的工程成熟度值得每一位框架设计者深入学习。

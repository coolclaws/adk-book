---
title: 第13章 模型集成
description: 深入分析 ADK models/ 模块，理解多模型提供商的统一抽象层设计
---

# 第13章 模型集成

ADK 的核心价值主张之一是「模型无关」——同一套 Agent 代码可以在 Gemini、Claude、GPT 等不同模型之间无缝切换。这一能力的实现全部集中在 `models/` 目录下，它通过一层精巧的抽象将异构的模型 API 统一在同一接口之后。本章将逐层拆解这套模型集成架构。

## 13.1 BaseLlm：统一的模型抽象

`BaseLlm` 是所有模型实现的基类，继承自 Pydantic 的 `BaseModel`，这意味着每一个 LLM 实例本身就是一个可序列化、可校验的数据对象：

```python
class BaseLlm(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)
    model: str  # 模型名称，如 "gemini-2.5-flash"

    @classmethod
    def supported_models(cls) -> list[str]:
        return []

    @abstractmethod
    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        ...

    def connect(self, llm_request: LlmRequest) -> BaseLlmConnection:
        raise NotImplementedError(...)
```

这里有三个关键设计决策。第一，`generate_content_async` 被定义为 `AsyncGenerator`——即使在非流式模式下也返回生成器，只是仅 yield 一次。这种统一的返回类型让调用方无需关心底层是否使用流式传输。第二，`supported_models()` 返回正则表达式列表，用于模型注册表的模式匹配。第三，`connect()` 方法为实时双向流（如 Gemini Live API）提供了连接接口。

值得注意的是 `_maybe_append_user_content` 这个辅助方法。当对话历史的最后一条消息不是 user 角色时，它会自动插入一条提示语，确保模型始终能正常响应。这反映了 ADK 在底层处理了大量模型 API 的边界情况。

## 13.2 LlmRequest 与 LlmResponse：请求响应的规范化

`LlmRequest` 封装了发送给模型的全部信息：

```python
class LlmRequest(BaseModel):
    model: Optional[str] = None
    contents: list[types.Content] = Field(default_factory=list)
    config: types.GenerateContentConfig = Field(
        default_factory=types.GenerateContentConfig
    )
    tools_dict: dict[str, BaseTool] = Field(default_factory=dict, exclude=True)
    cache_config: Optional[ContextCacheConfig] = None
```

`LlmRequest` 并不仅仅是一个数据容器——它提供了 `append_instructions()`、`append_tools()` 和 `set_output_schema()` 等方法，让框架的各个层级（Agent、Flow、Tool）能够逐步构建请求。`append_tools()` 的实现尤其值得关注：它会查找已有的 `function_declarations` 并合并，而非创建新的 Tool 对象，这是对 Gemini API 要求的精确适配。

`LlmResponse` 则统一了模型响应的表示。它的 `create()` 静态工厂方法负责将 `GenerateContentResponse` 转换为规范化的形式，处理了候选响应为空、内容被安全过滤、未知错误等多种边界情况：

```python
@staticmethod
def create(
    generate_content_response: types.GenerateContentResponse,
) -> LlmResponse:
    if generate_content_response.candidates:
        candidate = generate_content_response.candidates[0]
        if (candidate.content and candidate.content.parts) or \
           candidate.finish_reason == types.FinishReason.STOP:
            return LlmResponse(content=candidate.content, ...)
        else:
            return LlmResponse(error_code=candidate.finish_reason, ...)
    ...
```

`LlmResponse` 还携带了丰富的元数据：`grounding_metadata` 用于搜索增强、`usage_metadata` 用于 token 统计、`cache_metadata` 用于上下文缓存追踪、`avg_logprobs` 用于输出质量评估。这些字段的存在体现了 ADK 对生产环境可观测性的重视。

## 13.3 模型注册表：基于正则的自动发现

`LLMRegistry` 实现了一个简洁的服务定位器模式：

```python
_llm_registry_dict: dict[str, type[BaseLlm]] = {}

class LLMRegistry:
    @staticmethod
    def new_llm(model: str) -> BaseLlm:
        return LLMRegistry.resolve(model)(model=model)

    @staticmethod
    @lru_cache(maxsize=32)
    def resolve(model: str) -> type[BaseLlm]:
        for regex, llm_class in _llm_registry_dict.items():
            if re.compile(regex).fullmatch(model):
                return llm_class
        raise ValueError(f'Model {model} not found.')
```

注册发生在 `models/__init__.py` 中：

```python
LLMRegistry.register(Gemini)   # 匹配 r'gemini-.*'
LLMRegistry.register(Gemma)    # 匹配本地 Gemma 模型
LLMRegistry.register(ApigeeLlm)
```

当用户指定 `model="gemini-2.5-flash"` 时，注册表会遍历所有已注册的正则表达式，找到匹配的 `Gemini` 类并实例化。`resolve()` 使用了 `lru_cache` 避免重复的正则匹配开销。

这种设计的优雅之处在于扩展性：第三方只需继承 `BaseLlm`、定义 `supported_models()` 返回值、调用 `LLMRegistry.register()` 即可接入新模型。LiteLLM 的集成正是这样实现的——它作为一个桥接层，把 ADK 的请求格式转换为 OpenAI 兼容格式，从而支持数十种模型提供商。

## 13.4 Gemini 集成：一等公民的待遇

`Gemini` 类是最完整的模型实现。它通过 `google.genai.Client` 与 Gemini API 或 Vertex AI 交互，并在内部自动区分两种后端：

```python
@cached_property
def _api_backend(self) -> GoogleLLMVariant:
    return (
        GoogleLLMVariant.VERTEX_AI
        if self.api_client.vertexai
        else GoogleLLMVariant.GEMINI_API
    )
```

流式响应的处理借助 `StreamingResponseAggregator` 实现了一个重要的语义：流式模式下，每个文本片段标记为 `partial=True`，在流结束时发出一个包含完整内容的聚合响应。这让上层代码既能实时展示部分结果，又能在最终获得完整的响应对象。

`Gemini` 类还集成了上下文缓存管理器 `GeminiContextCacheManager`，在重复对话中自动缓存系统指令和工具声明等不变内容，显著降低长对话的 token 消耗和延迟。

## 13.5 第三方模型集成

ADK 通过两种方式支持非 Google 模型。

第一种是直接集成，以 `Claude` 类为例。它实现了 `BaseLlm`，内部将 `LlmRequest` 中的 `types.Content` 转换为 Anthropic SDK 所需的消息格式：

```python
class Claude(BaseLlm):
    # 将 google.genai.types 转换为 anthropic.types
    # 角色映射: "model" -> "assistant"
    # 工具声明转换: FunctionDeclaration -> ToolParam
```

第二种是通过 `LiteLlm` 桥接层，利用 litellm 库统一访问 OpenAI、Anthropic、Cohere 等数十种模型 API。`LiteLlm` 类负责双向转换——将 ADK 的 `Content/Part` 结构转为 OpenAI 的 `messages` 格式，再将 `ModelResponse` 转回 `LlmResponse`。这包括处理函数调用的差异（Gemini 的 `FunctionCall` vs OpenAI 的 `tool_calls`）、finish_reason 的映射（`tool_calls` -> `STOP`）等细节。

## 13.6 流式支持与实时连接

ADK 在模型层提供了两种流式模式。第一种是 Server-Sent Events (SSE) 风格的流式生成，通过 `generate_content_async(stream=True)` 触发。第二种是全双工的实时连接，通过 `connect()` 方法建立 WebSocket 连接（目前仅 Gemini 支持）。

`BaseLlmConnection` 定义了实时连接的协议：

```python
class BaseLlmConnection:
    async def send(self, llm_request: LlmRequest) -> None: ...
    async def receive(self) -> AsyncGenerator[LlmResponse, None]: ...
    async def close(self) -> None: ...
```

`GeminiLlmConnection` 实现了与 Gemini Live API 的双向通信，支持音频输入输出、实时中断等高级特性。这是 ADK 在多模态方向的重要布局。

## 13.7 设计启示

模型集成层的设计反映了几个重要原则。首先是「以 Gemini 为标准」——所有内部数据结构（Content、Part、FunctionCall）都使用 Google GenAI 的类型定义，其他模型需要适配这套标准而非反过来。其次是「渐进式复杂度」——简单场景下用户只需传一个模型名字符串，而需要精细控制时可以直接实例化模型类并传入配置。最后是注册表模式提供的开放扩展性，它让 ADK 的模型支持矩阵可以在不修改框架代码的情况下不断扩展。

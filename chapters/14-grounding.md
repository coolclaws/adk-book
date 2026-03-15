---
title: 第14章 Grounding 机制
description: 分析 ADK 的搜索增强生成能力，包括 Google Search grounding 和 Vertex AI Search 集成
---

# 第14章 Grounding 机制

大语言模型的固有缺陷之一是「知识截止」——模型训练数据有时效性限制，无法回答关于最新事件的问题。Grounding（接地）机制通过将外部信息源接入模型推理过程来解决这一问题。ADK 在工具层提供了多种 grounding 实现，将搜索增强生成（RAG）能力无缝融入 Agent 工作流。

## 14.1 Google Search Grounding：模型内置能力

`GoogleSearchTool` 是 ADK 中最基础的 grounding 工具。与普通工具不同，它并不执行本地代码，而是通过 `process_llm_request` 方法在请求中注入搜索配置，让 Gemini 模型在生成响应时自动调用 Google 搜索：

```python
class GoogleSearchTool(BaseTool):
    def __init__(self, *, bypass_multi_tools_limit: bool = False):
        super().__init__(name='google_search', description='google_search')
        self.bypass_multi_tools_limit = bypass_multi_tools_limit

    async def process_llm_request(
        self, *, tool_context: ToolContext, llm_request: LlmRequest,
    ) -> None:
        llm_request.config.tools = llm_request.config.tools or []
        if is_gemini_1_model(llm_request.model):
            llm_request.config.tools.append(
                types.Tool(google_search_retrieval=types.GoogleSearchRetrieval())
            )
        elif is_gemini_model(llm_request.model):
            llm_request.config.tools.append(
                types.Tool(google_search=types.GoogleSearch())
            )
```

这段代码揭示了一个重要的架构区分：Gemini 1.x 和 2.x 使用不同的搜索 API。1.x 使用 `GoogleSearchRetrieval`（检索式），2.x 使用 `GoogleSearch`（更深度集成的原生搜索）。ADK 在工具层自动处理了这种版本差异，用户无需关心底层 API 的变化。

使用方式极其简洁：

```python
from google.adk.tools import google_search

agent = LlmAgent(
    name="search_agent",
    model="gemini-2.5-flash",
    tools=[google_search],  # 预实例化的单例
    instruction="回答用户关于最新事件的问题。",
)
```

当 Gemini 模型使用搜索生成响应后，搜索结果的元信息会通过 `LlmResponse.grounding_metadata` 返回，其中包含搜索查询、引用的网页来源、支持度评分等结构化数据。这些元数据在后续的可观测性和评估环节中有重要作用。

## 14.2 工具如何修改 LLM 请求

要理解 grounding 工具的工作原理，需要先理解 ADK 的工具处理流程。在 `BaseTool` 中定义了一个关键方法 `process_llm_request`：

```python
class BaseTool:
    async def process_llm_request(
        self, *, tool_context: ToolContext, llm_request: LlmRequest,
    ) -> None:
        """在 LLM 请求发送前修改请求内容。"""
        ...
```

普通工具（如函数工具）在此方法中将自己的函数声明追加到请求的 `tools` 列表。而 grounding 工具则注入特殊的工具配置对象（如 `types.GoogleSearch()`），这些配置告诉 Gemini 模型在推理过程中激活内置的搜索能力。

这种「工具修改请求」的模式是 ADK 工具系统的核心设计——工具不仅可以在被调用时执行操作，还能在请求阶段影响模型的行为配置。这为 grounding 这类「模型增强」型工具提供了自然的接入点。

## 14.3 Enterprise Web Search：合规级搜索

在企业场景中，普通的 Google 搜索可能不满足数据合规要求。`EnterpriseWebSearchTool` 提供了企业级的 web grounding 能力：

```python
class EnterpriseWebSearchTool(BaseTool):
    async def process_llm_request(
        self, *, tool_context: ToolContext, llm_request: LlmRequest,
    ) -> None:
        if is_gemini_model(llm_request.model):
            llm_request.config.tools.append(
                types.Tool(enterprise_web_search=types.EnterpriseWebSearch())
            )
```

Enterprise Web Search 通过 Vertex AI 的企业搜索基础设施提供服务，支持数据驻留、访问控制等合规特性。从代码结构上看，它与 `GoogleSearchTool` 几乎一致——都是在 `process_llm_request` 阶段注入配置。这种统一的抽象让切换搜索后端只需更换工具实例。

## 14.4 GoogleSearchAgentTool：组合式搜索

当 Agent 需要同时使用搜索工具和其他函数工具时，Gemini 的某些版本存在限制。`GoogleSearchAgentTool` 通过一个巧妙的变通方案解决了这个问题——将搜索能力封装为一个独立的子 Agent：

```python
def create_google_search_agent(model: Union[str, BaseLlm]) -> LlmAgent:
    return LlmAgent(
        name='google_search_agent',
        model=model,
        description='An agent for performing Google search',
        instruction='You are a specialized Google search agent...',
        tools=[google_search],
    )

class GoogleSearchAgentTool(AgentTool):
    """将搜索子 Agent 包装为工具，绕过多工具限制。"""
    ...
```

这是 ADK 中「Agent 即工具」（Agent-as-Tool）模式的典型应用。父 Agent 可以自由搭配其他函数工具，当需要搜索时，通过工具调用机制将请求委派给专门的搜索子 Agent。这个子 Agent 独享搜索工具，不受多工具限制的影响。搜索结果以工具返回值的形式流回父 Agent，参与后续推理。

## 14.5 Grounding 元数据的流转

搜索增强生成的价值不仅在于获取信息，还在于让用户能够验证信息来源。ADK 通过 `GroundingMetadata` 将搜索溯源信息从模型层传递到应用层。

在 `LlmResponse` 中：

```python
class LlmResponse(BaseModel):
    grounding_metadata: Optional[types.GroundingMetadata] = None
```

在 LLM Flow 的处理流程中，grounding 元数据会被提取并附加到 Event 中。在 telemetry 层，搜索查询和引用来源会被记录为 span 属性，方便在生产环境中监控搜索质量和覆盖率。

对于 A2A 协议集成，Event 转换器会将 grounding 信息映射到 A2A 的事件格式中，确保跨框架交互时搜索溯源不会丢失。

## 14.6 自定义 RAG 模式

除了内置的搜索 grounding 工具，开发者还可以通过 ADK 的工具系统构建自定义的 RAG 流水线。一种常见模式是将向量检索封装为函数工具：

```python
from google.adk.tools import FunctionTool

async def search_knowledge_base(query: str) -> dict:
    """搜索内部知识库并返回相关文档片段。"""
    # 调用向量数据库或 Vertex AI Search
    results = await vector_store.similarity_search(query, top_k=5)
    return {"documents": [r.text for r in results]}

knowledge_tool = FunctionTool(func=search_knowledge_base)
```

这种方式的优势在于搜索逻辑完全可控——可以接入任意数据源、实施自定义的排序和过滤策略。检索到的文档会作为工具调用的返回值注入对话历史，模型在后续生成中自然地参考这些信息。

## 14.7 Vertex AI Search 深度集成

Vertex AI Search 提供了托管的企业搜索服务，支持结构化数据、非结构化文档和网页内容的索引与检索。在 ADK 中，可以通过自定义工具或 Enterprise Web Search 工具接入 Vertex AI Search 数据存储。

ADK 的 grounding 架构保持了极高的灵活性：底层是统一的工具接口，中间是 `process_llm_request` 的请求修改机制，上层是多种搜索策略的具体实现。这种分层设计意味着随着新的搜索能力（如多模态搜索、实时数据流搜索）的出现，框架可以快速适配而无需修改核心架构。

## 14.8 小结

ADK 的 grounding 机制体现了框架设计的一个核心理念：将复杂能力封装为简单接口。开发者无需理解搜索 API 的版本差异、请求格式的细节、元数据的传递路径——只需在工具列表中添加一个预定义实例即可获得搜索增强能力。同时，对于需要深度定制的场景，每一个抽象层都提供了清晰的扩展点。

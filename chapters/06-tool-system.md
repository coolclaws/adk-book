---
title: 第6章 工具系统
description: 分析 ADK 工具体系的设计、FunctionTool 的自动 Schema 生成、ToolContext 与认证机制
---

# 第6章 工具系统

## 6.1 工具体系概览

工具是 Agent 与外部世界交互的桥梁。ADK 的工具目录是整个仓库中文件数量最多的模块，包含 40 余个文件，涵盖了从基础抽象到具体实现的完整体系。

核心类层次：

```
BaseTool (ABC)                    # 抽象基类
├── FunctionTool                  # Python 函数包装
│   └── AuthenticatedFunctionTool # 带认证的函数工具
├── GoogleSearchTool              # Gemini 内置搜索
├── GoogleMapsGroundingTool       # 地图定位
├── AgentTool                     # 将 Agent 封装为工具
├── TransferToAgentTool           # Agent 转移工具
├── ExitLoopTool                  # 退出循环
├── LongRunningTool               # 长时运行工具
├── LoadArtifactsTool             # 加载制品
├── LoadMemoryTool                # 加载记忆
├── LangchainTool                 # LangChain 适配
├── CrewaiTool                    # CrewAI 适配
└── ...
```

## 6.2 BaseTool —— 工具基类

```python
class BaseTool(ABC):
    name: str
    description: str
    is_long_running: bool = False
    custom_metadata: Optional[dict[str, Any]] = None

    def __init__(self, *, name, description, is_long_running=False,
                 custom_metadata=None):
        self.name = name
        self.description = description
        self.is_long_running = is_long_running
        self.custom_metadata = custom_metadata
```

注意 `BaseTool` 没有继承 `pydantic.BaseModel`（与 `BaseAgent` 不同），而是一个普通的 ABC。这是因为工具的核心职责是"执行"，不需要 Pydantic 的数据验证和序列化能力。

BaseTool 定义了三个关键方法：

### _get_declaration

```python
def _get_declaration(self) -> Optional[types.FunctionDeclaration]:
    """返回工具的 OpenAPI 规范声明"""
    return None
```

`FunctionDeclaration` 是 Gemini API 中描述函数工具的标准格式，包含函数名、描述和参数 Schema。默认返回 `None`，表示该工具不需要注册到 LLM 的工具列表中（如内置的 Google Search）。

### run_async

```python
async def run_async(self, *, args: dict[str, Any],
                    tool_context: ToolContext) -> Any:
    raise NotImplementedError(...)
```

实际执行工具逻辑的方法。`args` 是 LLM 填充的参数字典，`tool_context` 提供了执行上下文。

### process_llm_request

```python
async def process_llm_request(self, *, tool_context, llm_request):
    llm_request.append_tools([self])
```

将工具声明添加到即将发送给 LLM 的请求中。大多数工具使用默认实现，但像 `GoogleSearchTool` 这样的内置工具需要以不同的方式注册（使用 `types.Tool(google_search=...)` 而非函数声明）。

## 6.3 FunctionTool —— 函数工具

`FunctionTool` 是开发者最常使用的工具类型。它将一个普通的 Python 函数自动转换为 Agent 可用的工具：

```python
class FunctionTool(BaseTool):
    def __init__(self, func: Callable[..., Any], *,
                 require_confirmation=False):
        name = func.__name__
        doc = inspect.cleandoc(func.__doc__)
        super().__init__(name=name, description=doc)
        self.func = func
        self._ignore_params = ['tool_context', 'input_stream']
```

函数名自动成为工具名，docstring 自动成为工具描述。`tool_context` 和 `input_stream` 参数会被自动过滤，不出现在工具的参数 Schema 中。

### 参数 Schema 自动生成

这是 FunctionTool 最核心的能力。`_get_declaration` 调用 `build_function_declaration` 函数，通过 Python 类型标注自动构建 JSON Schema：

```python
@override
def _get_declaration(self) -> Optional[types.FunctionDeclaration]:
    return types.FunctionDeclaration.model_validate(
        build_function_declaration(
            func=self.func,
            ignore_params=self._ignore_params,
            variant=self._api_variant,
        )
    )
```

类型映射规则定义在 `_function_parameter_parse_util.py` 中：

```python
_py_builtin_type_to_schema_type = {
    str:   types.Type.STRING,
    int:   types.Type.INTEGER,
    float: types.Type.NUMBER,
    bool:  types.Type.BOOLEAN,
    list:  types.Type.ARRAY,
    dict:  types.Type.OBJECT,
    None:  types.Type.NULL,
    Any:   None,
}
```

解析器支持丰富的类型标注：

| Python 类型 | Schema 类型 |
|-------------|-------------|
| `str`, `int`, `float`, `bool` | 基本类型 |
| `list[str]` | `ARRAY` + items |
| `dict` | `OBJECT` |
| `Optional[T]` | `nullable: true` |
| `Union[int, str]` | `anyOf` |
| `Literal["a", "b"]` | `STRING` + `enum` |
| `Enum` | `STRING` + `enum` |
| `pydantic.BaseModel` | 嵌套 `OBJECT` + properties |

默认值也会被自动提取并包含在 Schema 中。一个完整的示例：

```python
from enum import Enum

class Priority(Enum):
    HIGH = "high"
    LOW = "low"

def create_task(
    title: str,
    description: str = "",
    priority: Priority = Priority.LOW,
    tags: list[str] = [],
    tool_context: ToolContext = None,  # 自动过滤
) -> dict:
    """创建一个新任务。

    Args:
        title: 任务标题
        description: 任务描述
        priority: 优先级
        tags: 标签列表
    """
    return {"status": "created", "title": title}
```

这个函数会自动生成包含完整参数描述的 `FunctionDeclaration`，`tool_context` 参数不会出现在声明中。

### 执行流程

```python
@override
async def run_async(self, *, args, tool_context):
    # 1. 预处理参数（Pydantic 模型转换等）
    args_to_call = self._preprocess_args(args)

    # 2. 注入 tool_context（如果函数签名中有）
    signature = inspect.signature(self.func)
    if 'tool_context' in signature.parameters:
        args_to_call['tool_context'] = tool_context

    # 3. 过滤掉函数不接受的参数
    valid_params = set(signature.parameters)
    args_to_call = {k: v for k, v in args_to_call.items() if k in valid_params}

    # 4. 校验必填参数
    mandatory_args = self._get_mandatory_args()
    missing = [a for a in mandatory_args if a not in args_to_call]
    if missing:
        return {'error': f'Missing mandatory parameters: {missing}'}

    # 5. 处理确认机制
    if require_confirmation and not tool_context.tool_confirmation:
        tool_context.request_confirmation(...)
        return {'error': 'Requires confirmation'}

    # 6. 执行函数（自动处理同步/异步）
    return await self._invoke_callable(self.func, args_to_call)
```

`_invoke_callable` 会自动检测函数是同步还是异步的，对异步函数使用 `await`，对同步函数直接调用。这使得工具开发者不需要关心异步细节。

## 6.4 ToolContext —— 工具上下文

`ToolContext` 继承自 `CallbackContext`，为工具执行提供了丰富的上下文能力：

```python
class ToolContext(CallbackContext):
    function_call_id: Optional[str]    # 函数调用标识
    tool_confirmation: Optional[ToolConfirmation]  # 确认状态

    @property
    def actions(self) -> EventActions:
        return self._event_actions

    def request_credential(self, auth_config: AuthConfig) -> None:
        """请求认证凭证"""
        ...

    def get_auth_response(self, auth_config: AuthConfig) -> AuthCredential:
        """获取认证响应"""
        ...

    def request_confirmation(self, *, hint=None, payload=None) -> None:
        """请求用户确认"""
        ...

    async def search_memory(self, query: str) -> SearchMemoryResponse:
        """搜索长期记忆"""
        ...
```

通过 `ToolContext`，工具可以：
- 读写 session state（继承自 `CallbackContext`）
- 请求用户认证
- 搜索 Agent 的长期记忆
- 请求工具执行确认
- 操作 event actions（如设置 `transfer_to_agent`）

一个使用 `ToolContext` 的工具示例：

```python
def save_note(content: str, tool_context: ToolContext) -> str:
    """保存一条笔记到会话状态中。"""
    notes = tool_context.state.get("notes", [])
    notes.append(content)
    tool_context.state["notes"] = notes
    return f"已保存，当前共 {len(notes)} 条笔记。"
```

## 6.5 内置工具

### GoogleSearchTool

```python
class GoogleSearchTool(BaseTool):
    def __init__(self, *, bypass_multi_tools_limit=False):
        super().__init__(name='google_search', description='google_search')
        self.bypass_multi_tools_limit = bypass_multi_tools_limit

    @override
    async def process_llm_request(self, *, tool_context, llm_request):
        llm_request.config.tools = llm_request.config.tools or []
        if is_gemini_model(llm_request.model):
            llm_request.config.tools.append(
                types.Tool(google_search=types.GoogleSearch())
            )
```

GoogleSearchTool 不需要本地执行——搜索由模型端完成。它通过覆盖 `process_llm_request` 将 `google_search` 配置注入 LLM 请求，而非使用默认的函数声明方式。

使用时非常简洁：

```python
from google.adk.tools import google_search  # 预实例化的单例

agent = Agent(
    name="search_agent",
    model="gemini-2.0-flash",
    tools=[google_search],
)
```

### 其他内置工具

- `load_artifacts_tool`：从 ArtifactService 加载文件制品
- `load_memory_tool`：从 MemoryService 加载长期记忆
- `exit_loop_tool`：在 LoopAgent 中触发 escalate 退出循环
- `transfer_to_agent_tool`：Agent 间控制转移
- `get_user_choice_tool`：向用户请求选择

## 6.6 工具认证

`AuthenticatedFunctionTool` 在普通函数工具的基础上增加了认证层：

```python
class AuthenticatedFunctionTool(FunctionTool):
    def __init__(self, *, func, auth_config=None,
                 response_for_auth_required=None):
        super().__init__(func=func)
        self._ignore_params.append("credential")
        self._credentials_manager = CredentialManager(auth_config=auth_config)

    @override
    async def run_async(self, *, args, tool_context):
        # 尝试获取凭证
        credential = await self._credentials_manager.get_auth_credential(
            tool_context
        )
        if not credential:
            # 凭证不足，请求用户授权
            await self._credentials_manager.request_credential(tool_context)
            return "Pending User Authorization."

        # 将凭证注入函数参数
        return await self._run_async_impl(
            args=args, tool_context=tool_context, credential=credential
        )
```

认证流程分为两步：首先尝试从凭证管理器获取已有凭证；如果没有，则通过 `request_credential` 向客户端发起认证请求（如 OAuth 流程），此时工具返回"等待授权"的消息。客户端完成授权后，下一次调用就能获取到有效凭证。

函数中的 `credential` 参数会被添加到 `_ignore_params` 列表，不出现在 Schema 中——它由框架注入，而非由 LLM 填充。

## 6.7 BaseToolset —— 工具集

`BaseToolset` 用于动态提供一组工具，特别适合运行时才能确定工具列表的场景：

```python
# 在 LlmAgent 中的工具解析逻辑
async def _convert_tool_union_to_tools(tool_union, ctx, model, multiple_tools):
    if isinstance(tool_union, BaseTool):
        return [tool_union]
    if callable(tool_union):
        return [FunctionTool(func=tool_union)]
    # BaseToolset: 运行时展开
    return await tool_union.get_tools_with_prefix(ctx)
```

MCP（Model Context Protocol）工具集和 OpenAPI 工具集都是 BaseToolset 的典型实现——它们从外部服务动态获取工具定义。

## 6.8 工具确认机制

`FunctionTool` 支持 `require_confirmation` 参数，可以是布尔值或判断函数：

```python
def dangerous_action(file_path: str) -> str:
    """删除指定文件。"""
    ...

tool = FunctionTool(
    func=dangerous_action,
    require_confirmation=True,
)
```

当需要确认时，工具不会立即执行，而是通过 `tool_context.request_confirmation()` 向客户端发送确认请求。只有收到确认响应后，工具才会真正执行。这为危险操作提供了人机协同的安全网。

## 6.9 小结

ADK 的工具系统体现了"约定优于配置"的理念。开发者只需编写一个带类型标注的 Python 函数，框架就能自动完成 Schema 生成、参数校验、同步/异步适配、上下文注入等所有繁重工作。`BaseTool` 的两方法抽象（`_get_declaration` + `run_async`）保持了扩展的灵活性，而 `ToolContext` 提供了访问 ADK 全部能力的统一入口。从简单的函数调用到带认证的 API 访问，工具系统为 Agent 赋予了几乎无限的外部交互能力。

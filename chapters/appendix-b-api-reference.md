# 附录B API 参考

本附录汇总 ADK 框架中最重要的类与接口，按模块分类呈现。每个条目包含类签名、所属模块及简要说明。完整参数列表请参阅对应章节或源码文档。

## B.1 Agent 类（agents/）

### BaseAgent

```python
class BaseAgent(BaseModel):
    name: str
    description: str = ''
    sub_agents: list[BaseAgent] = []
    before_agent_callback: Optional[BeforeAgentCallback] = None
    after_agent_callback: Optional[AfterAgentCallback] = None
```

所有 Agent 的基类。定义了 Agent 树结构、生命周期回调和 `run_async()` 执行入口。详见第3章。

### LlmAgent

```python
class LlmAgent(BaseAgent):
    model: Union[str, BaseLlm] = 'gemini-2.5-flash'
    instruction: Union[str, InstructionProvider] = ''
    tools: list[ToolUnion] = []
    generate_content_config: Optional[GenerateContentConfig] = None
    planner: Optional[BasePlanner] = None
    code_executor: Optional[BaseCodeExecutor] = None
    input_schema: Optional[type] = None
    output_schema: Optional[type] = None
    before_model_callback: Optional[BeforeModelCallback] = None
    after_model_callback: Optional[AfterModelCallback] = None
    before_tool_callback: Optional[BeforeToolCallback] = None
    after_tool_callback: Optional[AfterToolCallback] = None
```

核心 Agent 实现，封装了 LLM 调用、工具执行和回调链的完整流程。`Agent` 是其别名。详见第4章。

### SequentialAgent

```python
class SequentialAgent(BaseAgent):
    ...
```

按顺序依次执行 `sub_agents` 列表中的子 Agent。适用于流水线式任务编排。详见第5章。

### ParallelAgent

```python
class ParallelAgent(BaseAgent):
    ...
```

并行执行所有子 Agent，各子 Agent 在隔离环境中独立运行。适用于可并发处理的任务。详见第5章。

### LoopAgent

```python
class LoopAgent(BaseAgent):
    max_iterations: Optional[int] = None
```

循环执行子 Agent 序列，直到达到 `max_iterations` 上限或某个子 Agent 触发 escalate。详见第5章。

## B.2 工具类（tools/）

### BaseTool

```python
class BaseTool:
    name: str
    description: str
    is_long_running: bool = False
    custom_metadata: Optional[dict[str, Any]] = None

    async def run_async(self, *, args: dict, tool_context: ToolContext) -> Any: ...
    def _get_declaration(self) -> Optional[FunctionDeclaration]: ...
```

所有工具的抽象基类。子类须实现 `run_async()` 方法。`_get_declaration()` 返回 OpenAPI 格式的函数声明供模型调用。详见第6章。

### FunctionTool

```python
class FunctionTool(BaseTool):
    def __init__(self, func: Callable, require_confirmation: Union[bool, Callable] = False): ...
```

将普通 Python 函数包装为工具。自动从函数签名和文档字符串提取名称、描述和参数声明。详见第6章。

### ToolContext

Agent 执行工具时传入的上下文对象，提供对 Session 状态、Artifact 服务和事件操作的访问能力。工具函数可通过类型标注自动注入该参数。

## B.3 会话与记忆服务（sessions/、memory/）

### BaseSessionService

```python
class BaseSessionService(ABC):
    async def create_session(self, *, app_name, user_id, state=None, session_id=None) -> Session: ...
    async def get_session(self, *, app_name, user_id, session_id, config=None) -> Optional[Session]: ...
    async def list_sessions(self, *, app_name, user_id=None) -> ListSessionsResponse: ...
    async def delete_session(self, *, app_name, user_id, session_id) -> None: ...
    async def append_event(self, session, event) -> Event: ...
```

会话管理的抽象接口。框架提供 `InMemorySessionService`、`DatabaseSessionService` 和 `VertexAiSessionService` 等实现。详见第8章。

### BaseMemoryService

```python
class BaseMemoryService(ABC):
    async def add_session_to_memory(self, session) -> None: ...
    async def search_memory(self, *, app_name, user_id, query) -> SearchMemoryResponse: ...
    async def add_events_to_memory(self, *, app_name, user_id, events, ...) -> None: ...
```

长期记忆管理的抽象接口。支持将会话历史写入记忆存储，并通过语义检索召回相关记忆。详见第8章。

## B.4 Runner（runners.py）

### Runner

```python
class Runner:
    def __init__(self, *,
        agent: BaseAgent,
        app_name: str = '',
        session_service: BaseSessionService,
        artifact_service: Optional[BaseArtifactService] = None,
        memory_service: Optional[BaseMemoryService] = None,
        credential_service: Optional[BaseCredentialService] = None,
    ): ...

    async def run_async(self, *, user_id, session_id, new_message, run_config=None
    ) -> AsyncGenerator[Event, None]: ...
    def run(self, *, user_id, session_id, new_message, run_config=None) -> list[Event]: ...
```

框架的执行引擎。负责协调 Agent 执行、事件分发、状态持久化和服务编排。`run_async()` 返回事件异步生成器，`run()` 为同步便捷方法。详见第10章。

### InMemoryRunner

```python
class InMemoryRunner(Runner):
    def __init__(self, agent, *, app_name='InMemoryRunner', ...): ...
```

内置内存服务实现的 Runner 子类，适用于快速原型开发和测试场景。

## B.5 事件类型（events/）

### Event

```python
class Event(LlmResponse):
    invocation_id: str
    author: str
    actions: EventActions
    branch: Optional[str] = None
    id: str
    timestamp: float

    def is_final_response(self) -> bool: ...
    def get_function_calls(self) -> list[FunctionCall]: ...
    def get_function_responses(self) -> list[FunctionResponse]: ...
```

ADK 中所有通信的基本载体。继承自 `LlmResponse`，携带模型输出内容和 Agent 动作指令。`author` 标识事件来源（`'user'` 或 Agent 名称）。详见第9章。

### EventActions

事件中的动作描述，包含状态变更（`state_delta`）、Agent 转移（`transfer_to_agent`）、上升委托（`escalate`）等指令。

## B.6 模型接口（models/）

### BaseLlm

```python
class BaseLlm(BaseModel):
    model: str

    @classmethod
    def supported_models(cls) -> list[str]: ...
    async def generate_content_async(self, request: LlmRequest, stream: bool = True
    ) -> AsyncGenerator[LlmResponse, None]: ...
    async def connect(self) -> BaseLlmConnection: ...
```

LLM 后端的抽象接口。`generate_content_async()` 实现流式内容生成，`connect()` 用于双向实时通信。通过 `LlmRegistry` 注册和发现模型实现。详见第13章。

## B.7 Artifact 服务（artifacts/）

### BaseArtifactService

```python
class BaseArtifactService(ABC):
    async def save_artifact(self, *, app_name, user_id, filename, artifact, session_id=None) -> int: ...
    async def load_artifact(self, *, app_name, user_id, filename, version=None, session_id=None) -> Optional[Any]: ...
    async def list_artifact_keys(self, *, app_name, user_id, session_id=None) -> list[str]: ...
    async def delete_artifact(self, *, app_name, user_id, filename, session_id=None) -> None: ...
```

文件与二进制数据的版本化存储抽象。`save_artifact()` 返回递增的版本号，支持会话级和用户级两种作用域。详见第11章。

## B.8 代码执行器（code_executors/）

### BaseCodeExecutor

```python
class BaseCodeExecutor(BaseModel):
    stateful: bool = False
    error_retry_attempts: int = 2

    async def execute_code(self, invocation_context, code_input) -> CodeExecutionResult: ...
```

代码执行的抽象接口。`stateful` 控制是否在多次调用间保持执行状态。框架提供沙箱容器和本地进程等实现。详见第12章。

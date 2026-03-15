---
title: 第8章 会话与记忆
description: 深入分析 sessions/ 和 memory/ 模块，涵盖会话管理、状态持久化和长期记忆服务
---

# 第8章 会话与记忆

会话（Session）和记忆（Memory）是 Agent 系统中实现连续对话和知识积累的两大基石。ADK 将二者清晰分离：会话管理短期交互状态，记忆管理长期知识检索。本章深入分析这两个模块的设计与实现。

## 8.1 Session 数据模型

`Session` 是 ADK 会话系统的核心数据结构，定义在 `sessions/session.py` 中：

```python
class Session(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
        arbitrary_types_allowed=True,
        alias_generator=alias_generators.to_camel,
        populate_by_name=True,
    )

    id: str
    app_name: str
    user_id: str
    state: dict[str, Any] = Field(default_factory=dict)
    events: list[Event] = Field(default_factory=list)
    last_update_time: float = 0.0
```

每个 Session 通过 `(app_name, user_id, session_id)` 三元组唯一标识。`state` 字典承载了可变的应用状态，`events` 列表记录了完整的交互历史——包括用户输入、模型响应、函数调用等所有事件。

### 状态的分层管理

ADK 的状态系统支持三个作用域层级，通过键名前缀区分：

- **Session 级**：无前缀，如 `"counter"`，仅当前会话可见
- **User 级**：`"user:"` 前缀，如 `"user:preferences"`，同一用户的所有会话共享
- **App 级**：`"app:"` 前缀，如 `"app:config"`，所有用户的所有会话共享
- **Temp 级**：`"temp:"` 前缀，临时状态，不会被持久化

## 8.2 BaseSessionService 抽象接口

`BaseSessionService` 定义了会话服务的标准接口：

```python
class BaseSessionService(ABC):
    @abstractmethod
    async def create_session(self, *, app_name, user_id,
                             state=None, session_id=None) -> Session: ...

    @abstractmethod
    async def get_session(self, *, app_name, user_id,
                          session_id, config=None) -> Optional[Session]: ...

    @abstractmethod
    async def list_sessions(self, *, app_name,
                            user_id=None) -> ListSessionsResponse: ...

    @abstractmethod
    async def delete_session(self, *, app_name, user_id,
                             session_id) -> None: ...

    async def append_event(self, session: Session, event: Event) -> Event:
        if event.partial:
            return event
        self._apply_temp_state(session, event)
        event = self._trim_temp_delta_state(event)
        self._update_session_state(session, event)
        session.events.append(event)
        return event
```

`append_event` 的实现尤其值得关注。它并非抽象方法，而是在基类中提供了默认逻辑：

1. **跳过部分事件**：`partial` 事件（流式传输的中间片段）不写入会话
2. **应用临时状态**：`temp:` 前缀的状态增量立即应用到内存中的 Session
3. **裁剪临时增量**：从事件的 `state_delta` 中移除临时键，避免持久化
4. **更新会话状态**：将非临时的状态增量合并到 Session 的 `state` 中

## 8.3 InMemorySessionService

内存实现是最轻量的会话服务，适用于开发和测试：

```python
class InMemorySessionService(BaseSessionService):
    # 三层嵌套字典：app_name -> user_id -> session_id -> Session
    sessions: dict[str, dict[str, dict[str, Session]]]
    user_state: dict  # 用户级状态存储
    app_state: dict   # 应用级状态存储
```

其 `_merge_state()` 方法在获取 Session 时将三层状态合并：

```python
def _merge_state(self, app_name, user_id, session):
    merged = dict(session.state)
    # 注入 app: 前缀的全局状态
    for key, value in self.app_state.get(app_name, {}).items():
        merged[f"app:{key}"] = value
    # 注入 user: 前缀的用户状态
    for key, value in self.user_state.get(f"{app_name}/{user_id}", {}).items():
        merged[f"user:{key}"] = value
    return merged
```

框架明确标注此实现"不适用于多线程生产环境"——它没有并发控制，纯粹为快速原型验证而设计。

## 8.4 DatabaseSessionService

生产级的会话服务基于 SQLAlchemy 异步 ORM，支持 SQLite、MySQL、PostgreSQL 等多种数据库后端：

```python
class DatabaseSessionService(BaseSessionService):
    def __init__(self, db_url: str):
        if 'sqlite' in db_url and ':memory:' in db_url:
            engine = create_async_engine(db_url, poolclass=StaticPool)
        else:
            engine = create_async_engine(db_url, pool_pre_ping=True)
```

数据库模型使用三张表分层存储状态：

- **StorageSession**：会话元数据和 Session 级状态
- **StorageAppState**：App 级共享状态
- **StorageUserState**：User 级共享状态

`append_event` 方法使用每会话锁实现进程内串行化，并配合数据库行级锁确保并发安全：

```python
async def append_event(self, session, event):
    async with self._get_session_lock(session.id):
        # 原子写入事件和状态更新
        # 处理过期会话的重新加载
```

## 8.5 记忆系统概述

如果说 Session 是"工作记忆"，那么 Memory 就是"长期记忆"。`memory/` 模块提供了将会话历史转化为可检索知识的能力。

### BaseMemoryService

```python
class BaseMemoryService(ABC):
    @abstractmethod
    async def add_session_to_memory(self, session: Session) -> None:
        """将会话添加到记忆服务。一个会话可能在其生命周期中被多次添加。"""

    @abstractmethod
    async def search_memory(self, *, app_name, user_id, query) -> SearchMemoryResponse:
        """搜索匹配查询的记忆。"""

    async def add_events_to_memory(self, *, app_name, user_id, events, ...) -> None:
        """添加事件列表到记忆（可选实现）。"""

    async def add_memory(self, *, app_name, user_id, memories, ...) -> None:
        """直接添加记忆条目（可选实现）。"""
```

接口设计体现了渐进式能力：`add_session_to_memory` 和 `search_memory` 是必须实现的核心方法，而 `add_events_to_memory` 和 `add_memory` 提供了更细粒度的控制，默认抛出 `NotImplementedError`。

## 8.6 InMemoryMemoryService

内存实现使用简单的关键词匹配进行搜索：

```python
class InMemoryMemoryService(BaseMemoryService):
    def __init__(self):
        self._lock = threading.Lock()
        self._sessions: dict[str, list[Event]] = {}

    async def search_memory(self, *, app_name, user_id, query):
        query_words = set(re.findall(r'\w+', query.lower()))
        # 遍历所有事件，提取文本中的单词
        # 如果任何查询词出现在事件文本中，则匹配
```

显然这不是生产可用的语义搜索，但它清晰地展示了记忆服务的接口契约。线程锁（`threading.Lock`）保证了基本的并发安全。

## 8.7 VertexAiRagMemoryService

真正强大的记忆实现依托 Vertex AI 的 RAG（检索增强生成）服务：

```python
class VertexAiRagMemoryService(BaseMemoryService):
    def __init__(self, rag_corpus, similarity_top_k=5,
                 vector_distance_threshold=10):
        self.rag_corpus = rag_corpus
        self.similarity_top_k = similarity_top_k
        self.vector_distance_threshold = vector_distance_threshold
```

**写入流程**：`add_session_to_memory` 将会话事件序列化为 JSON，写入临时文件，然后上传到 RAG 语料库。文件的 `display_name` 携带了 `app_name` 和 `user_id` 元数据，用于后续的过滤检索。

**检索流程**：`search_memory` 执行 RAG 检索查询，按 `app_name` 和 `user_id` 过滤结果，从 JSON 编码的上下文中重建事件对象。一个重要的细节是 `_merge_event_lists()` 辅助函数——它合并具有重叠时间戳的事件列表，避免搜索结果中的重复。

```python
async def search_memory(self, *, app_name, user_id, query):
    results = rag.retrieval_query(
        rag_resources=[self.rag_corpus],
        text=query,
        similarity_top_k=self.similarity_top_k,
        vector_distance_threshold=self.vector_distance_threshold,
    )
    # 过滤、解码、合并事件列表
    return SearchMemoryResponse(memories=merged_events)
```

## 8.8 Session 与 Memory 的协作

在 Runner 的执行流程中，Session 和 Memory 各司其职：

1. **Session 提供上下文**：当前会话的 `events` 列表构成 LLM 的对话历史
2. **Memory 扩展知识**：在构建 LLM 请求时，框架调用 `search_memory` 查询相关的历史记忆，作为额外的上下文注入
3. **Session 记录结果**：每轮交互的事件通过 `append_event` 写入当前 Session
4. **Memory 定期摄入**：会话结束或达到特定条件时，通过 `add_session_to_memory` 将完整会话写入长期记忆

这种分层设计使得 ADK 既能保持当前对话的连贯性，又能利用历史交互中的知识——这正是构建真正"有记忆"的 AI Agent 的关键。

## 8.9 小结

ADK 的会话与记忆系统展现了清晰的分层架构：`Session` 作为数据模型，`SessionService` 管理生命周期和持久化，`MemoryService` 实现长期知识检索。从内存实现到数据库实现再到云端 RAG 服务，每一层都遵循相同的抽象接口，开发者可以根据场景自由选择和替换。状态的三级作用域设计（App/User/Session）和临时状态机制，则体现了框架对实际应用需求的深入理解。

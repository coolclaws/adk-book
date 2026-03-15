---
title: 第11章 Artifact 服务
description: 深入分析 artifacts/ 模块，涵盖 Artifact 存储、版本管理、GCS 集成和工具上下文交互
---

# 第11章 Artifact 服务

Agent 在执行过程中不仅产生文本，还会生成图片、文件、数据表等各种"制品"（Artifact）。ADK 的 Artifact 服务为这些非文本内容提供了统一的存储、版本管理和检索能力。

## 11.1 Artifact 的定位

在 ADK 架构中，Artifact 与 Event 形成互补关系：Event 记录交互的流程和文本内容，Artifact 承载二进制数据和大型文件。将二者分离的设计动机是清晰的——Session 的事件列表需要高效序列化和传输，如果将图片等大尺寸数据内联存储，会严重拖慢系统性能。

## 11.2 ArtifactVersion 元数据

每个 Artifact 版本都有对应的元数据记录：

```python
class ArtifactVersion(BaseModel):
    """Artifact 版本的元数据"""
    version: int          # 单调递增的版本标识
    create_time: float    # 创建时间戳
    mime_type: str        # MIME 类型
    metadata: dict        # 自定义元数据
```

版本号从 0 开始递增，每次 `save_artifact` 调用都会生成新版本。这种追加式设计支持了 Artifact 的完整历史追溯。

## 11.3 BaseArtifactService 抽象接口

`BaseArtifactService` 定义了 Artifact 服务的完整契约：

```python
class BaseArtifactService(ABC):
    @abstractmethod
    async def save_artifact(
        self, *, app_name, user_id, session_id,
        filename, artifact, # artifact 是 types.Part 对象
    ) -> int:
        """保存 Artifact，返回版本号"""

    @abstractmethod
    async def load_artifact(
        self, *, app_name, user_id, session_id,
        filename, version=None,
    ) -> Optional[types.Part]:
        """加载 Artifact，默认返回最新版本"""

    @abstractmethod
    async def list_artifact_keys(
        self, *, app_name, user_id, session_id,
    ) -> list[str]:
        """列出所有 Artifact 文件名"""

    @abstractmethod
    async def delete_artifact(
        self, *, app_name, user_id, session_id, filename,
    ) -> None:
        """删除 Artifact"""

    @abstractmethod
    async def list_versions(
        self, *, app_name, user_id, session_id, filename,
    ) -> list[int]:
        """列出 Artifact 的所有版本号"""

    @abstractmethod
    async def list_artifact_versions(
        self, *, app_name, user_id, session_id, filename,
    ) -> list[ArtifactVersion]:
        """列出版本元数据"""

    @abstractmethod
    async def get_artifact_version(
        self, *, app_name, user_id, session_id,
        filename, version,
    ) -> Optional[ArtifactVersion]:
        """获取特定版本的元数据"""
```

接口围绕 `(app_name, user_id, session_id, filename)` 四元组定位 Artifact，加上 `version` 实现版本级访问。`artifact` 参数使用 `types.Part` 类型——这与 Event 中的 Content Part 是同一数据结构，保证了数据流转的一致性。

辅助函数 `ensure_part` 负责将字典输入规范化为 `types.Part` 实例：

```python
def ensure_part(artifact) -> types.Part:
    """将字典转换为 Part 对象，支持 camelCase 和 snake_case"""
    if isinstance(artifact, dict):
        return types.Part.model_validate(artifact)
    return artifact
```

## 11.4 作用域管理：User 与 Session

Artifact 支持两种作用域，通过文件名前缀区分：

```python
def _file_has_user_namespace(filename: str) -> bool:
    return filename.startswith("user:")

def _artifact_path(self, app_name, user_id, session_id, filename):
    if self._file_has_user_namespace(filename):
        # 用户级：跨会话共享
        return f"{app_name}/{user_id}/user/{filename}"
    else:
        # 会话级：仅当前会话可见
        return f"{app_name}/{user_id}/{session_id}/{filename}"
```

**Session 级 Artifact**（默认）：绑定到特定会话，会话删除时一并清理。适合临时生成的中间文件。

**User 级 Artifact**（`user:` 前缀）：跨会话持久化，适合用户头像、偏好文件等长期数据。

## 11.5 InMemoryArtifactService

内存实现将所有 Artifact 存储在字典中：

```python
class InMemoryArtifactService(BaseArtifactService):
    def __init__(self):
        # 键为路径字符串，值为 (artifact_data, version_metadata) 列表
        self._artifacts: dict[str, list] = {}

    async def save_artifact(self, *, app_name, user_id,
                            session_id, filename, artifact):
        path = self._artifact_path(app_name, user_id, session_id, filename)
        if path not in self._artifacts:
            self._artifacts[path] = []

        version = len(self._artifacts[path])
        # 检测 MIME 类型
        mime_type = self._detect_mime_type(artifact)
        # 创建版本元数据
        version_meta = ArtifactVersion(
            version=version,
            create_time=time.time(),
            mime_type=mime_type,
        )
        self._artifacts[path].append((artifact, version_meta))
        return version

    async def load_artifact(self, *, app_name, user_id,
                            session_id, filename, version=None):
        path = self._artifact_path(...)
        entries = self._artifacts.get(path, [])
        if not entries:
            return None
        if version is None:
            version = len(entries) - 1  # 默认最新版本
        return entries[version][0]
```

版本管理通过列表索引实现——列表中的位置就是版本号，`len(entries)` 就是下一个版本号。简洁但仅适用于开发测试。

## 11.6 GcsArtifactService

生产环境下的 Artifact 服务基于 Google Cloud Storage：

```python
class GcsArtifactService(BaseArtifactService):
    def __init__(self, bucket_name: str):
        self._bucket_name = bucket_name
        self._client = storage.Client()
```

### 存储路径设计

GCS 实现使用层次化的 blob 名称：

```
# Session 级 Artifact
{app_name}/{user_id}/{session_id}/{filename}/{version}

# User 级 Artifact
{app_name}/{user_id}/user/{filename}/{version}
```

版本号作为路径的最后一个段，利用 GCS 的前缀查询实现高效的版本列举。

### 版本递增逻辑

```python
async def save_artifact(self, **kwargs):
    # 查询现有版本
    versions = await self._list_versions(...)
    new_version = max(versions) + 1 if versions else 0

    # 构建 blob 路径
    blob_name = f"{prefix}/{filename}/{new_version}"

    # 上传数据
    if artifact.inline_data:
        blob.upload_from_string(
            artifact.inline_data.data,
            content_type=artifact.inline_data.mime_type,
        )
    elif artifact.text:
        blob.upload_from_string(artifact.text, content_type="text/plain")
```

### 数据格式支持

GCS 实现支持两种数据格式：
- **inline_data**：带 MIME 类型的二进制数据（图片、音频等）
- **text**：纯文本内容

元数据以 blob 属性的形式存储，键值均转换为字符串以满足 GCS 的约束。

## 11.7 与工具上下文的集成

Artifact 服务在 Agent 执行中通过 `ToolContext` 暴露给工具：

```python
class ToolContext:
    async def save_artifact(self, filename, artifact):
        """工具调用此方法保存 Artifact"""
        version = await self._artifact_service.save_artifact(
            app_name=self._app_name,
            user_id=self._user_id,
            session_id=self._session_id,
            filename=filename,
            artifact=artifact,
        )
        # 记录到事件的 artifact_delta 中
        self._actions.artifact_delta[filename] = version
        return version

    async def load_artifact(self, filename, version=None):
        """工具调用此方法加载 Artifact"""
        return await self._artifact_service.load_artifact(...)
```

关键细节在于 `artifact_delta` 的记录——每次保存 Artifact 时，文件名和版本号被写入当前事件的 `actions.artifact_delta`。这使得事件流成为 Artifact 变更的完整审计日志，任何时刻都可以追溯哪个工具在哪次调用中创建或更新了哪个 Artifact。

## 11.8 Runner 中的 Artifact 处理

在 Runner 的消息处理流程中，用户上传的二进制内容会被自动提取为 Artifact：

```python
# Runner._append_new_message_to_session
for part in new_message.parts:
    if part.inline_data:
        # 自动保存为 Artifact
        await self.artifact_service.save_artifact(
            filename=generated_filename,
            artifact=part,
        )
```

这个自动提取机制对开发者完全透明——用户发送图片时，Runner 自动将其存储为 Artifact，Agent 收到的是精简后的事件，需要时再通过 `ToolContext` 加载原始数据。

## 11.9 小结

ADK 的 Artifact 服务围绕"内容与元数据分离"的核心理念设计。通过版本化存储、双级作用域和透明的工具集成，它解决了 Agent 系统中非文本数据管理的核心挑战。从 `InMemoryArtifactService` 的轻量实现到 `GcsArtifactService` 的云端方案，开发者可以无缝切换存储后端而不改动业务逻辑。`artifact_delta` 机制更是将 Artifact 变更纳入了事件溯源体系，保证了系统的完整可追溯性。

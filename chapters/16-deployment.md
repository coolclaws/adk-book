---
title: 第16章 部署方案
description: 分析 ADK 的 apps/ 和 cli/ 模块，覆盖从本地开发到云端生产的完整部署路径
---

# 第16章 部署方案

Agent 从开发到上线需要经历本地调试、Web 预览、容器化打包、云端部署等多个阶段。ADK 通过 `apps/` 模块定义应用结构，通过 `cli/` 模块提供命令行工具链，覆盖了从开发到生产的完整部署路径。本章将逐一分析这些部署方案。

## 16.1 App 模型：应用的顶层容器

`App` 类是 ADK 应用的最高层抽象，它将 Agent、插件和运行时配置组合为一个完整的应用单元：

```python
class App(BaseModel):
    name: str
    root_agent: BaseAgent
    plugins: list[BasePlugin] = Field(default_factory=list)
    events_compaction_config: Optional[EventsCompactionConfig] = None
    context_cache_config: Optional[ContextCacheConfig] = None
    resumability_config: Optional[ResumabilityConfig] = None
```

`App` 与 `BaseAgent` 的区别在于它承载了运行时关注点。`events_compaction_config` 控制事件压缩策略——当会话事件过多时，自动摘要历史事件以控制上下文窗口大小。`context_cache_config` 为所有 LLM Agent 启用上下文缓存。`resumability_config` 支持调用中断后的恢复能力——这对长时间运行的 Agent 任务至关重要。

`ResumabilityConfig` 标记为 `@experimental`，反映了它仍在演进中：

```python
@experimental
class ResumabilityConfig(BaseModel):
    is_resumable: bool = False
```

当启用后，ADK 可以在长时间运行的函数调用期间暂停执行，稍后从最后一个事件恢复。这种能力的前提是工具调用必须具备幂等性。

## 16.2 CLI 工具链

ADK 的命令行工具基于 Click 框架构建，提供了 `adk` 命令及其子命令：

```python
@click.group(context_settings={"max_content_width": 240})
@click.version_option(version.__version__)
def main():
    """Agent Development Kit CLI tools."""
    pass
```

核心子命令包括：

- `adk run`：在终端中交互式运行 Agent
- `adk web`：启动带 Web UI 的开发服务器
- `adk api_server`：启动纯 API 服务器（无 UI）
- `adk deploy`：部署到 Cloud Run 或 Vertex AI Agent Engine
- `adk eval`：运行评估测试

### 交互式运行

`adk run` 最为直接，它加载 Agent 模块并启动一个 REPL 循环：

```python
async def run_interactively(
    root_agent_or_app, artifact_service, session, session_service, ...
):
    app = (root_agent_or_app
           if isinstance(root_agent_or_app, App)
           else App(name=session.app_name, root_agent=root_agent_or_app))
    runner = Runner(
        app=app,
        artifact_service=artifact_service,
        session_service=session_service,
        credential_service=credential_service,
    )
    while True:
        query = input('[user]: ')
        if query == 'exit':
            break
        async with Aclosing(runner.run_async(...)) as agen:
            async for event in agen:
                if event.content and event.content.parts:
                    if text := ''.join(part.text or '' for part in event.content.parts):
                        click.echo(f'[{event.author}]: {text}')
```

注意这里自动将 `LlmAgent` 包装为 `App`——这让用户可以直接传入 Agent 而不必手动创建 App 对象，体现了渐进式 API 设计的理念。

CLI 还支持通过 JSON 文件批量输入查询，适用于自动化测试和演示录制：

```python
class InputFile(BaseModel):
    state: dict[str, object]
    queries: list[str]
```

## 16.3 FastAPI Web 服务器

`adk web` 和 `adk api_server` 都基于 `get_fast_api_app()` 函数构建 FastAPI 应用。这个函数是 ADK 部署架构的核心集成点：

```python
def get_fast_api_app(
    *, agents_dir: str,
    session_service_uri: Optional[str] = None,
    artifact_service_uri: Optional[str] = None,
    memory_service_uri: Optional[str] = None,
    web: bool,
    a2a: bool = False,
    host: str = "127.0.0.1",
    port: int = 8000,
    trace_to_cloud: bool = False,
    reload_agents: bool = False,
    ...
) -> FastAPI:
```

这个函数的参数列表揭示了 ADK 的服务架构。每种后端服务都支持通过 URI 配置：

- **Session Service**：默认使用 `InMemorySessionService`，生产环境可配置 `DatabaseSessionService`（支持 PostgreSQL 等数据库）
- **Artifact Service**：默认内存存储，可扩展到 GCS 等持久化存储
- **Memory Service**：管理长期记忆，默认内存实现
- **Eval 管理器**：支持本地文件或 GCS 存储评估数据

服务的创建通过 `ServiceRegistry` 进行，它是一个可扩展的服务工厂，第三方插件可以注册自定义的服务实现。

Web 服务器还支持 Agent 热重载——当开发目录中的 Agent 代码发生变化时，通过 `watchdog` 文件系统监控器自动重新加载，无需重启服务器。

## 16.4 Docker 容器化

`adk deploy cloud_run` 命令自动生成 Dockerfile 并构建容器：

```python
_DOCKERFILE_TEMPLATE = """
FROM python:3.11-slim
WORKDIR /app
RUN adduser --disabled-password --gecos "" myuser
USER myuser
ENV PATH="/home/myuser/.local/bin:$PATH"
ENV GOOGLE_GENAI_USE_VERTEXAI=1
ENV GOOGLE_CLOUD_PROJECT={gcp_project_id}
ENV GOOGLE_CLOUD_LOCATION={gcp_region}
RUN pip install google-adk=={adk_version}
COPY --chown=myuser:myuser "agents/{app_name}/" "/app/agents/{app_name}/"
{install_agent_deps}
EXPOSE {port}
CMD adk {command} --port={port} {host_option} ...
"""
```

模板中有几个值得注意的安全实践：使用非 root 用户运行、固定 ADK 版本号避免依赖漂移、通过环境变量配置 GCP 项目和区域。如果 Agent 目录中存在 `requirements.txt`，依赖会被自动安装。

## 16.5 Cloud Run 部署

Cloud Run 部署流程是完全自动化的。CLI 会执行以下步骤：

1. 在临时目录中生成 Dockerfile
2. 将 Agent 代码复制到构建上下文
3. 使用 `gcloud builds submit` 构建容器镜像
4. 使用 `gcloud run deploy` 部署到 Cloud Run

整个过程通过 `subprocess` 调用 gcloud CLI 完成，用户只需提供项目 ID 和区域即可。

## 16.6 Vertex AI Agent Engine 部署

对于企业级部署，ADK 支持直接部署到 Vertex AI Agent Engine。部署模板与 Cloud Run 不同，它生成一个使用 `AdkApp` 包装器的 Python 模块：

```python
_AGENT_ENGINE_APP_TEMPLATE = """
from vertexai.agent_engines import AdkApp

if {is_config_agent}:
    from google.adk.agents import config_agent_utils
    root_agent = config_agent_utils.from_config("{agent_folder}/root_agent.yaml")
else:
    from .agent import {adk_app_object}

adk_app = AdkApp(
    {adk_app_type}={adk_app_object},
    enable_tracing={trace_to_cloud_option},
)
"""
```

Agent Engine 提供了托管的 Agent 运行环境，包括自动伸缩、会话管理、监控等企业功能。`AdkApp` 包装器负责将 ADK Agent 适配为 Agent Engine 的接口规范。

## 16.7 A2A 集成

`get_fast_api_app` 的 `a2a=True` 参数启用 A2A 协议支持。启用后，服务器会额外注册 A2A 端点，允许外部 Agent 框架通过标准化协议与 ADK Agent 通信。这将在下一章详细讨论。

## 16.8 AdkWebServer 架构

`AdkWebServer` 类是 Web 服务器的核心，它将所有服务组件组装在一起：

```python
adk_web_server = AdkWebServer(
    agent_loader=agent_loader,
    session_service=session_service,
    artifact_service=artifact_service,
    memory_service=memory_service,
    credential_service=credential_service,
    eval_sets_manager=eval_sets_manager,
    eval_set_results_manager=eval_set_results_manager,
    agents_dir=agents_dir,
)
```

`AgentLoader` 负责从文件系统动态加载 Agent 模块，支持多个 Agent 目录并行管理。`AdkWebServer` 在此基础上提供了 REST API 端点，包括：会话管理、消息发送与接收（SSE 流式）、Agent 图可视化、评估数据管理等。

## 16.9 从开发到生产的渐进路径

ADK 的部署方案设计了一条清晰的渐进路径：

1. **开发阶段**：`adk run` 快速迭代，零配置启动
2. **调试阶段**：`adk web` 提供可视化界面，实时查看对话流、事件序列、Agent 路由
3. **测试阶段**：`adk eval` 运行自动化评估，集成 CI/CD
4. **预生产阶段**：Docker 容器化，本地模拟生产环境
5. **生产阶段**：部署到 Cloud Run（灵活）或 Agent Engine（托管）

每个阶段的迁移都不需要修改 Agent 代码本身——同一个 `agent.py` 文件从开发一路用到生产。变化的只是运行时的服务配置（内存存储切换为数据库、本地执行切换为云端托管）。这种设计极大降低了部署的认知负担和风险。

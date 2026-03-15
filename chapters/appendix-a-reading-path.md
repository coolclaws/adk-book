# 附录A 阅读路径

不同背景的读者对 ADK 框架的关注点各不相同。本附录针对四类典型读者，给出从入门到进阶的章节阅读顺序与理由，帮助你以最短路径获取所需知识。

## A.1 应用开发者：快速构建智能体

**目标读者**：希望尽快用 ADK 搭建可运行的 Agent 应用，侧重"怎么用"而非"怎么实现"。

**推荐阅读顺序**：

1. **第1章 总览**（01-overview）—— 建立对 ADK 整体能力的认知，了解框架能解决什么问题。
2. **第4章 LLM Agent**（04-llm-agent）—— 这是最核心的构建单元。掌握 `LlmAgent` 的参数配置、指令编写与回调机制，足以构建单 Agent 应用。
3. **第6章 工具系统**（06-tool-system）—— Agent 的能力边界由工具决定。学习 `FunctionTool` 的封装方式与 `ToolContext` 的使用，是让 Agent "动手做事"的关键。
4. **第8章 会话与记忆**（08-session-memory）—— 任何实际应用都需要状态管理。理解 Session 的生命周期和 Memory 的检索机制，才能构建多轮对话体验。
5. **第10章 Runner**（10-runner）—— Runner 是串联所有组件的执行入口。掌握 `Runner.run_async()` 的调用方式与事件流消费模式。
6. **第7章 多智能体协作**（07-multi-agent）—— 当单 Agent 无法满足需求时，学习如何通过 `sub_agents` 和委托机制实现多 Agent 协作。
7. **第16章 部署**（16-deployment）—— 应用开发的最后一步是上线。了解 ADK 提供的部署选项，将应用推向生产环境。

**跳过建议**：初次阅读可跳过第12章（代码执行）、第14章（Grounding）和第15章（评估），待需要时再回头查阅。

## A.2 框架开发者：深入理解架构

**目标读者**：希望为 ADK 贡献代码、开发插件，或基于 ADK 进行二次开发的框架工程师。

**推荐阅读顺序**：

1. **第1章 总览**（01-overview）—— 把握全局设计意图。
2. **第2章 仓库结构**（02-repo-structure）—— 理解源码组织方式是阅读任何大型项目的前提。熟悉 `src/google/adk/` 下二十多个子目录的职责划分。
3. **第3章 Agent 基类**（03-agent-base）—— `BaseAgent` 是整个继承体系的根。深入理解其 Pydantic 模型定义、`run_async` 生命周期和回调链机制。
4. **第18章 设计哲学**（18-design-philosophy）—— 尽早阅读设计哲学，有助于在后续章节中理解"为什么这样设计"而非仅仅"设计了什么"。
5. **第9章 事件系统**（09-event-system）—— Event 是 ADK 中所有组件通信的载体。理解 `Event`、`EventActions` 的数据结构是读懂执行流的关键。
6. **第5章 工作流 Agent**（05-workflow-agents）—— 学习 `SequentialAgent`、`ParallelAgent`、`LoopAgent` 如何通过组合模式扩展 `BaseAgent`。
7. **第10章 Runner**（10-runner）—— 从 Runner 的实现角度理解事件循环、状态管理和服务编排的全过程。
8. **第13章 模型集成**（13-model-integration）—— 理解 `BaseLlm` 抽象和 `LlmRegistry` 的注册机制，掌握如何接入新的模型后端。
9. **第17章 A2A 协议**（17-a2a-protocol）—— 了解 Agent-to-Agent 的跨进程通信协议设计。

**跳过建议**：第16章（部署）可在需要时查阅，不影响对架构的理解。

## A.3 ML 工程师：模型集成与优化

**目标读者**：关注如何将不同 LLM 接入 ADK，以及如何评估和优化 Agent 表现的机器学习工程师。

**推荐阅读顺序**：

1. **第1章 总览**（01-overview）—— 建立基本认知。
2. **第13章 模型集成**（13-model-integration）—— 核心章节。深入学习 `BaseLlm` 接口、`generate_content_async` 的流式协议、以及如何通过 `LlmRegistry` 注册自定义模型。
3. **第4章 LLM Agent**（04-llm-agent）—— 理解 Agent 如何调用模型，包括 `generate_content_config`、`before_model_callback` 和 `after_model_callback` 的拦截点。
4. **第14章 Grounding**（14-grounding）—— 学习如何通过 Google Search 等外部知识源增强模型的事实性，以及 RAG 模式的实现方式。
5. **第12章 代码执行**（12-code-execution）—— 了解 `BaseCodeExecutor` 的抽象以及如何让模型生成并执行代码。
6. **第15章 评估**（15-evaluation）—— 掌握 ADK 的评估框架，学习如何系统地衡量 Agent 的质量指标。
7. **第6章 工具系统**（06-tool-system）—— 理解 Function Calling 在 ADK 中的实现机制，这是模型与外部世界交互的桥梁。

**跳过建议**：第7章（多智能体）、第11章（Artifact）和第17章（A2A）与模型集成关系较弱，可按需查阅。

## A.4 DevOps 工程师：部署与运维

**目标读者**：负责将 ADK 应用部署到生产环境、关注可观测性与运维的工程师。

**推荐阅读顺序**：

1. **第1章 总览**（01-overview）—— 了解框架全貌。
2. **第2章 仓库结构**（02-repo-structure）—— 了解项目依赖和模块边界，为容器化和 CI/CD 打基础。
3. **第16章 部署**（16-deployment）—— 核心章节。学习 ADK 提供的 `apps/` 模块（如 `AgentApp`）、CLI 工具，以及与 Cloud Run、Vertex AI 等平台的集成方式。
4. **第10章 Runner**（10-runner）—— 理解 Runner 的会话管理和服务依赖注入，这直接影响部署架构中的状态存储选型。
5. **第8章 会话与记忆**（08-session-memory）—— 不同的 `SessionService` 实现（InMemory、Database、VertexAI）对应不同的部署拓扑和持久化策略。
6. **第11章 Artifact 服务**（11-artifact-service）—— 了解文件存储的抽象层，选择合适的后端（本地文件系统 vs GCS）。
7. **第17章 A2A 协议**（17-a2a-protocol）—— 在微服务架构下，Agent 之间的网络通信协议是部署拓扑设计的重要考量。

**跳过建议**：第3-5章的 Agent 实现细节、第12章代码执行和第15章评估可在需要排查问题时再深入阅读。

---
title: 第12章 代码执行
description: 深入分析 code_executors/ 模块，涵盖代码执行器的设计、沙箱策略和安全考量
---

# 第12章 代码执行

让 Agent 编写并执行代码，是实现数据分析、数学计算、自动化操作等高级能力的关键。ADK 的 `code_executors/` 模块提供了从无沙箱本地执行到云端安全执行的多层方案，开发者可以根据安全需求灵活选择。

## 12.1 BaseCodeExecutor：执行器的抽象基础

所有代码执行器都继承自 `BaseCodeExecutor`：

```python
class BaseCodeExecutor(BaseModel):
    optimize_data_file: bool = False
    stateful: bool = False
    error_retry_attempts: int = 2

    code_block_delimiters: list = [
        ("```tool_code\n", "\n```"),
        ("```python\n", "\n```"),
    ]
    execution_result_delimiters: tuple = ("```tool_output\n", "\n```")

    @abstractmethod
    async def execute_code(
        self,
        invocation_context: InvocationContext,
        code_execution_input: CodeExecutionInput,
    ) -> CodeExecutionResult:
        """执行代码，返回执行结果"""
```

### 核心配置项

**`optimize_data_file`**：是否从请求中提取数据文件（如 CSV）并预处理。启用后，框架会解析用户上传的数据文件，以优化代码对数据的访问。

**`stateful`**：是否在多次执行间保持状态。有状态执行器可以在后续调用中访问之前定义的变量和导入，无状态执行器则每次从零开始。

**`error_retry_attempts`**：连续失败时的重试次数，默认为 2。当代码执行出错时，框架将错误信息反馈给 LLM，LLM 可以修正代码后重试。

**`code_block_delimiters`**：代码块的识别标记。框架通过这些分隔符从 LLM 响应中提取需要执行的代码段，支持 `tool_code` 和 `python` 两种标记格式。

**`execution_result_delimiters`**：执行结果的格式化标记，用于将输出包装为结构化格式返回给 LLM。

## 12.2 UnsafeLocalCodeExecutor：本地执行

顾名思义，这是一个**不安全**的本地执行器——它直接在宿主进程中运行 Python 代码：

```python
class UnsafeLocalCodeExecutor(BaseCodeExecutor):
    stateful: bool = Field(default=False)
    optimize_data_file: bool = Field(default=False)

    async def execute_code(self, invocation_context, code_execution_input):
        code = code_execution_input.code
        stdout_capture = io.StringIO()
        stderr_output = ""

        # 准备执行环境
        exec_globals = {}
        if 'if __name__' in code:
            exec_globals['__name__'] = '__main__'

        try:
            with contextlib.redirect_stdout(stdout_capture):
                exec(code, exec_globals)
        except Exception as e:
            stderr_output = str(e)

        return CodeExecutionResult(
            stdout=stdout_capture.getvalue(),
            stderr=stderr_output,
            output_files=[],
        )
```

### 执行机制

1. 创建隔离的全局命名空间 `exec_globals`
2. 如果代码包含 `if __name__` 守卫，注入 `__name__ = '__main__'`
3. 重定向 `stdout` 捕获打印输出
4. 通过 `exec()` 执行代码
5. 捕获异常信息作为 `stderr`

### 安全警告

`UnsafeLocalCodeExecutor` 类名中的"Unsafe"是刻意的警示。`exec()` 在宿主进程中执行任意 Python 代码，意味着：

- 可以访问宿主文件系统
- 可以执行网络请求
- 可以修改或删除系统文件
- 可以安装恶意软件

它强制 `stateful=False` 和 `optimize_data_file=False`，最大限度地限制了危害范围，但本质上仍然不适合任何生产环境。

## 12.3 ContainerCodeExecutor：Docker 沙箱

容器执行器使用 Docker 提供进程级隔离：

```python
class ContainerCodeExecutor(BaseCodeExecutor):
    image: str = "python:3.11-slim"
    stateful: bool = False

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._client = docker.from_env()
        self._container = None
        atexit.register(self._cleanup_container)
```

### 沙箱策略

**容器生命周期管理**：

```python
def _ensure_container(self):
    if not self._container:
        self._container = self._client.containers.run(
            image=self.image,
            detach=True,
            tty=True,
        )
        # 验证 Python 可用性
        exit_code, _ = self._container.exec_run(['which', 'python3'])
        if exit_code != 0:
            raise RuntimeError("Python3 not found in container")
```

**代码执行**：

```python
async def execute_code(self, invocation_context, code_execution_input):
    self._ensure_container()
    exit_code, output = self._container.exec_run(
        ['python3', '-c', code_execution_input.code],
        demux=True,  # 分离 stdout 和 stderr
    )
    stdout, stderr = output
    return CodeExecutionResult(
        stdout=stdout.decode() if stdout else "",
        stderr=stderr.decode() if stderr else "",
    )
```

**资源清理**：

```python
def _cleanup_container(self):
    if self._container:
        self._container.stop()
        self._container.remove()
        self._container = None
```

### 隔离特性

| 维度 | 保护级别 |
|------|---------|
| 文件系统 | 完全隔离，容器内文件系统独立 |
| 网络 | 可通过 Docker 网络策略限制 |
| 进程 | 容器级隔离，不影响宿主进程 |
| 状态 | 强制无状态，每次执行互不影响 |
| 资源 | 通过 `atexit` 确保容器清理 |

`demux=True` 参数确保 stdout 和 stderr 被独立捕获，避免输出混杂。

## 12.4 VertexAiCodeExecutor：云端执行

Vertex AI 执行器将代码执行委托给 Google Cloud 的代码解释器扩展：

```python
class VertexAiCodeExecutor(BaseCodeExecutor):
    def __init__(self, resource_name=None):
        self._resource_name = resource_name
        # 初始化 Vertex AI Code Interpreter Extension

    async def execute_code(self, invocation_context, code_execution_input):
        # 预置标准库导入
        code_with_imports = self._get_code_with_imports(
            code_execution_input.code
        )
        # 调用 Vertex AI 执行
        result = await self._execute_code_interpreter(
            code=code_with_imports,
            files=code_execution_input.input_files,
        )
        return result
```

### 预置导入

Vertex AI 执行器自动为代码注入常用库：

```python
def _get_code_with_imports(self, code):
    imports = """
import io
import math
import re
import matplotlib
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import scipy

def crop(s, max_len=2000):
    return s[:max_len] + '...' if len(s) > max_len else s

def explore_df(df):
    # DataFrame 探索工具函数
    ...
"""
    return imports + code
```

`crop()` 和 `explore_df()` 两个工具函数特别贴心——`crop` 防止超长输出淹没 LLM 上下文，`explore_df` 提供了快速查看 DataFrame 的标准方式。

### 输出文件处理

```python
# 支持的输出格式
SUPPORTED_IMAGE_TYPES = ['png', 'jpg', 'jpeg']
SUPPORTED_DATA_TYPES = ['csv']

# 执行结果中的文件被提取为 Artifact
for output_file in result.output_files:
    ext = output_file.name.split('.')[-1]
    if ext in SUPPORTED_IMAGE_TYPES:
        mime_type = f"image/{ext}"
    elif ext in SUPPORTED_DATA_TYPES:
        mime_type = "text/csv"
```

Vertex AI 执行器是三者中唯一**有状态**的实现——通过 execution ID 维持跨次调用的状态，这使得 Agent 可以在多轮对话中逐步构建数据分析管道。

## 12.5 安全性对比

三种执行器形成了清晰的安全梯度：

```
安全性：低 ─────────────────────────────── 高
        UnsafeLocal    Container    VertexAI

功能性：高 ─────────────────────────────── 中
        完全访问宿主    Docker隔离    云端沙箱

有状态：  否             否            是

适用场景：开发调试     自托管生产     云端生产
```

**UnsafeLocalCodeExecutor**：零隔离，仅用于完全可信的开发环境。

**ContainerCodeExecutor**：进程级隔离，适合自托管部署。安全性取决于 Docker 配置和镜像选择。

**VertexAiCodeExecutor**：Google Cloud 管理的沙箱，提供最强的隔离保证，但依赖云服务。

## 12.6 错误处理与重试

`BaseCodeExecutor` 的 `error_retry_attempts` 配置与 Flow 的执行循环协作实现自动重试：

```python
# Flow 执行循环（伪代码）
for attempt in range(code_executor.error_retry_attempts + 1):
    result = await code_executor.execute_code(ctx, input)
    if not result.stderr:
        break  # 执行成功
    # 将错误信息反馈给 LLM
    # LLM 分析错误并生成修正后的代码
    # 下一轮循环执行修正后的代码
```

这种"执行-反馈-修正"的循环让 Agent 具备了自我纠错能力。LLM 可以根据错误信息（如 `ImportError`、`TypeError`）调整代码，通常在 1-2 次重试内解决问题。

## 12.7 输入输出处理

### CodeExecutionInput

```python
class CodeExecutionInput:
    code: str                    # 待执行的代码
    input_files: list[File]      # 输入文件列表
```

### CodeExecutionResult

```python
class CodeExecutionResult:
    stdout: str                  # 标准输出
    stderr: str                  # 错误输出
    output_files: list[File]     # 生成的文件
```

当 `optimize_data_file=True` 时，框架会从用户请求中提取 CSV 等数据文件，转换为 `input_files` 传递给执行器。执行器生成的 `output_files`（如图表图片、处理后的数据文件）则通过 Artifact 服务持久化。

## 12.8 与 Agent 系统的集成

代码执行器通过 `code_executor` 属性挂载到 `LlmAgent`：

```python
agent = LlmAgent(
    name="data_analyst",
    model="gemini-2.0-flash",
    instruction="你是一个数据分析师，善于用 Python 代码解决问题。",
    code_executor=ContainerCodeExecutor(image="python:3.11-slim"),
)
```

当 LLM 返回包含代码块的响应时，Flow 会自动识别代码分隔符，提取代码段，调用执行器执行，并将结果（stdout/stderr）格式化后反馈给 LLM。整个过程对 Agent 开发者透明，只需选择合适的执行器并配置即可。

## 12.9 小结

ADK 的代码执行模块体现了"安全与便利的阶梯式平衡"设计理念。三种执行器覆盖了从开发到生产的全场景需求：`UnsafeLocalCodeExecutor` 追求极致便利，`ContainerCodeExecutor` 提供可控的隔离，`VertexAiCodeExecutor` 实现云端级安全。错误重试机制赋予了 Agent 自我纠错能力，输入输出处理则与 Artifact 服务无缝集成。在部署生产系统时，务必根据威胁模型选择合适的隔离级别——代码执行是 Agent 系统中攻击面最大的组件之一，安全选型的重要性不容忽视。

---
title: 第15章 评估框架
description: 深入分析 ADK evaluation/ 模块，理解 Agent 行为的自动化测试与质量评估体系
---

# 第15章 评估框架

构建 Agent 最困难的环节之一不是编写代码，而是验证 Agent 是否按照预期行为运作。ADK 在 `evaluation/` 模块中提供了一套完整的评估框架，覆盖了从测试用例定义、自动推理、到多维度质量评估的全流程。本章将深入分析这套评估体系的架构设计。

## 15.1 评估数据模型

评估框架的基石是一组精心设计的数据模型。`EvalCase` 定义了单个评估用例：

```python
class EvalCase(EvalBaseModel):
    eval_id: str
    conversation: Optional[StaticConversation] = None
    conversation_scenario: Optional[ConversationScenario] = None
    session_input: Optional[SessionInput] = None
    rubrics: Optional[list[Rubric]] = None
    final_session_state: Optional[SessionState] = Field(default_factory=dict)
```

这里有一个关键的互斥约束——`conversation` 和 `conversation_scenario` 必须且只能指定其中一个。`conversation` 是静态对话序列，用户的每一轮输入都已预先确定；`conversation_scenario` 则是一个对话场景描述，由用户模拟器动态生成用户输入。这两种模式分别对应确定性测试和探索性测试。

每轮对话用 `Invocation` 表示：

```python
class Invocation(EvalBaseModel):
    invocation_id: str = ""
    user_content: genai_types.Content
    final_response: Optional[genai_types.Content] = None
    intermediate_data: Optional[IntermediateDataType] = None
    rubrics: Optional[list[Rubric]] = None
```

`intermediate_data` 可以是 `IntermediateData`（包含工具调用和响应的有序列表）或 `InvocationEvents`（更细粒度的事件序列）。这两种表示形式分别面向简洁性和完整性。

多个评估用例组成 `EvalSet`，它是评估执行的基本单元。

## 15.2 评估指标体系

ADK 预置了多种评估指标，通过 `PrebuiltMetrics` 枚举定义：

```python
class PrebuiltMetrics(Enum):
    TOOL_TRAJECTORY_AVG_SCORE = "tool_trajectory_avg_score"
    RESPONSE_EVALUATION_SCORE = "response_evaluation_score"
    RESPONSE_MATCH_SCORE = "response_match_score"
    SAFETY_V1 = "safety_v1"
    FINAL_RESPONSE_MATCH_V2 = "final_response_match_v2"
    RUBRIC_BASED_FINAL_RESPONSE_QUALITY_V1 = "rubric_based_final_response_quality_v1"
    HALLUCINATIONS_V1 = "hallucinations_v1"
    RUBRIC_BASED_TOOL_USE_QUALITY_V1 = "rubric_based_tool_use_quality_v1"
```

这些指标可以分为三类。

**轨迹评估指标**：`TOOL_TRAJECTORY_AVG_SCORE` 比较 Agent 实际的工具调用序列与预期序列是否一致，是最精确的行为验证手段。`RUBRIC_BASED_TOOL_USE_QUALITY_V1` 则使用评分标准（rubric）对工具使用质量进行更灵活的评判。

**最终响应评估指标**：`RESPONSE_MATCH_SCORE` 将实际响应与参考答案进行比对，`FINAL_RESPONSE_MATCH_V2` 是其改进版本，`RUBRIC_BASED_FINAL_RESPONSE_QUALITY_V1` 使用自定义评分标准评估响应质量。

**安全与合规指标**：`SAFETY_V1` 检查响应是否包含不安全内容，`HALLUCINATIONS_V1` 检测 Agent 是否产生了幻觉（即生成与工具返回信息不一致的内容）。

每个指标都可以配置阈值和判分选项：

```python
class EvalMetric(EvalBaseModel):
    metric_name: str
    threshold: float
    criterion: Optional[BaseCriterion] = None
```

## 15.3 轨迹评估器

`TrajectoryEvaluator` 是最直观的评估器实现，它逐步比较实际和预期的工具调用序列：

```python
class TrajectoryEvaluator(Evaluator):
    def evaluate_invocations(
        self,
        actual_invocations: list[Invocation],
        expected_invocations: Optional[list[Invocation]],
    ) -> EvaluationResult:
        for actual, expected in zip(actual_invocations, expected_invocations):
            actual_tool_uses = get_all_tool_calls(actual.intermediate_data)
            expected_tool_uses = get_all_tool_calls(expected.intermediate_data)
            tool_use_accuracy = (
                1.0 if self._are_tool_calls_equal(
                    actual_tool_uses, expected_tool_uses
                ) else 0.0
            )
            ...

    def _are_tool_calls_equal(self, actual, expected) -> bool:
        if len(actual_tool_calls) != len(expected_tool_calls):
            return False
        for actual, expected in zip(actual_tool_calls, expected_tool_calls):
            if actual.name != expected.name or actual.args != expected.args:
                return False
        return True
```

轨迹评估采用严格的精确匹配——工具名称和参数都必须完全一致。这适用于确定性流程（如「先查询库存，再创建订单」）。对于更灵活的场景，可以使用基于 rubric 的评估器。

## 15.4 LLM-as-Judge 评估

对于无法用精确匹配衡量的指标，ADK 采用「LLM 作为评审」（LLM-as-Judge）的方法。`JudgeModelOptions` 控制评审模型的行为：

```python
class JudgeModelOptions(EvalBaseModel):
    judge_model: str = "gemini-2.5-flash"
    judge_model_config: Optional[genai_types.GenerateContentConfig] = ...
    num_samples: int = 5  # 多次采样以提高稳定性
```

`num_samples=5` 反映了一个实践经验：单次 LLM 评判的结果具有随机性，通过多次采样并聚合可以显著提高评估的可靠性。

基于 rubric 的评估器（如 `RubricBasedFinalResponseQualityV1`）使用自定义评分标准来指导 LLM 评审。评分标准可以在 `EvalCase` 级别或 `Invocation` 级别设置，提供了从粗粒度到细粒度的评估控制。

## 15.5 AgentEvaluator：评估入口

`AgentEvaluator` 是评估框架的主入口，它编排了完整的评估流程：

```python
class AgentEvaluator:
    @staticmethod
    async def evaluate(
        agent_module: str,
        eval_dataset_file_path_or_dir: str,
        num_runs: int = NUM_RUNS,
        agent_name: Optional[str] = None,
        print_detailed_results: bool = True,
    ):
        ...
```

评估流程分为三个阶段。

**第一阶段：推理（Inference）**。加载 Agent 模块、创建 Runner、对每个评估用例运行 Agent 并收集实际输出。这一步可以执行 `num_runs` 次以评估行为的稳定性。

**第二阶段：评估（Evaluation）**。将实际输出与预期输出送入各评估器，计算每个指标的分数。

**第三阶段：结果聚合**。按指标维度汇总多次运行的分数，计算均值，与阈值比较，生成通过/失败的判定。

Agent 的加载遵循约定优于配置的原则——评估器在指定的 Python 模块中查找 `root_agent` 变量或 `get_agent_async()` 函数：

```python
@staticmethod
async def _get_agent_for_eval(module_name, agent_name=None):
    agent_module = importlib.import_module(module_path)
    if hasattr(agent_module_with_agent, "root_agent"):
        root_agent = agent_module_with_agent.root_agent
    elif hasattr(agent_module_with_agent, "get_agent_async"):
        root_agent, _ = await agent_module_with_agent.get_agent_async()
```

## 15.6 用户模拟器

对于 `conversation_scenario` 模式的评估用例，ADK 提供了用户模拟器来动态生成用户输入。`UserSimulatorProvider` 支持两种模拟器：

- `StaticUserSimulator`：按预定义的脚本逐步输出用户消息
- `LlmBackedUserSimulator`：使用另一个 LLM 根据场景描述生成真实感的用户输入

后者特别适合测试 Agent 的鲁棒性——它能生成各种表达方式、追问、话题切换等难以预先枚举的用户行为。

## 15.7 评估数据集的编写

ADK 支持两种格式的评估数据。新格式基于 `EvalSet` 的 Pydantic schema，推荐使用：

```json
{
  "eval_set_id": "customer_service_v1",
  "eval_cases": [
    {
      "eval_id": "order_status_query",
      "conversation": [
        {
          "user_content": {"role": "user", "parts": [{"text": "我的订单状态是什么？"}]},
          "final_response": {"role": "model", "parts": [{"text": "..."}]},
          "intermediate_data": {
            "tool_uses": [
              {"name": "get_order_status", "args": {"order_id": "12345"}}
            ]
          }
        }
      ]
    }
  ]
}
```

旧格式（`.test.json` 文件中的扁平字典列表）仍然被支持，框架内部会自动转换。`migrate_eval_data_to_new_schema` 工具方法可以帮助迁移历史数据。

## 15.8 与 CI/CD 集成

`AgentEvaluator.evaluate()` 方法在评估失败时会通过 `assert` 抛出错误，这意味着它可以直接在 pytest 测试套件中使用：

```python
import pytest
from google.adk.evaluation import AgentEvaluator

@pytest.mark.asyncio
async def test_agent_behavior():
    await AgentEvaluator.evaluate(
        agent_module="my_agent.agent",
        eval_dataset_file_path_or_dir="tests/eval_data/",
        num_runs=2,
    )
```

失败报告会详细列出每个指标的预期阈值与实际分数、每轮对话的预期和实际响应、工具调用的差异等信息，便于快速定位问题。

## 15.9 小结

ADK 的评估框架将 Agent 测试从「手动验证」提升到了「自动化质量保证」的水平。它通过分层的指标体系覆盖了从行为正确性到输出质量的多个维度，通过 LLM-as-Judge 处理了难以精确匹配的评估场景，通过用户模拟器支持了探索性测试。这套框架不仅是一个测试工具，更是 Agent 开发的持续质量保障基础设施。

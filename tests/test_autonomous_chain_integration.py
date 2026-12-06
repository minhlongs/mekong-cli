"""Integration tests for the autonomy loop guard chain.

Covers: FailureCircuitBreaker -> PEVOrchestrator,
AutonomousLoopController -> AutonomousEngine.process_goal,
breaker recovery after timeout, and MekongCoreRuntimeImpl.execute()
end-to-end block.

Deliberately does NOT touch test_autonomous_loop_controller.py or
test_autonomous_runtime_trust_matrix.py.
"""

from __future__ import annotations

import time
from pathlib import Path

from src.core.autonomous import AutonomousEngine
from src.core.failure_circuit_breaker import FailureCircuitBreaker
from src.core.orchestrator.runner import RecipeOrchestrator
from src.core.protocols import Step
from src.core.runtime_adapter import AgentId, MekongCoreRuntimeImpl, Task
from src.harness.pev.orchestrator import PEVOrchestrator


def test_breaker_open_blocks_pev_pipeline(tmp_path: Path) -> None:
    """A tripped FailureCircuitBreaker makes PEVOrchestrator.run() short-circuit."""
    recipe_file = tmp_path / "blocked_recipe.md"
    recipe_file.write_text(
        "---\nname: blocked-goal\n---\n\n## Goal\nblocked-goal\n\n## Steps\n\n"
        "1. **step one** — echo hello\n",
        encoding="utf-8",
    )

    orch = PEVOrchestrator()
    goal = "blocked-goal"
    for _ in range(3):
        orch._failure_breaker.on_failure(goal)
    assert orch._failure_breaker.is_open(goal) is True

    result = orch.run(recipe_file)
    assert result.success is False
    assert "circuit_open" in result.error
    assert result.steps_total == 0  # no step executed


def test_loop_controller_halt_blocks_process_goal() -> None:
    """A halted loop controller makes AutonomousEngine.process_goal() return goal_halted."""
    engine = AutonomousEngine()
    goal = "halted-goal"
    for _ in range(3):
        engine._loop_controller.record_failure(goal)
    assert engine._loop_controller.should_stop_goal(goal) is True

    result = engine.process_goal(goal)
    assert result.result_status == "goal_halted"
    assert result.executed is False


def test_recovery_after_timeout_allows_retry() -> None:
    """After recovery_timeout elapses, an OPEN breaker promotes to HALF_OPEN and allows a retry."""
    breaker = FailureCircuitBreaker(
        failure_threshold=3, recovery_timeout=0.1, success_threshold=1
    )
    goal = "recoverable-goal"
    for _ in range(3):
        breaker.on_failure(goal)
    assert breaker.is_open(goal) is True
    assert breaker.can_attempt(goal) is False

    time.sleep(0.15)
    assert breaker.can_attempt(goal) is True  # promoted to HALF_OPEN

    # A failure during HALF_OPEN trips back to OPEN.
    breaker.on_failure(goal)
    assert breaker.is_open(goal) is True


def test_runtime_adapter_end_to_end_block() -> None:
    """MekongCoreRuntimeImpl.execute() blocks a goal whose breaker is OPEN (Gate 0)."""
    breaker = FailureCircuitBreaker(failure_threshold=1, recovery_timeout=300.0)
    goal = "blocked-runtime-goal"
    breaker.on_failure(goal)  # threshold=1 -> OPEN immediately
    assert breaker.is_open(goal) is True

    rt = MekongCoreRuntimeImpl(
        dispatcher=None,
        tool_registry=None,
        failure_breaker=breaker,
    )
    task = Task(
        id="t1",
        step=Step(id="step-0", description=goal, params={"goal_id": "g1", "agent": "default"}),
        agent=AgentId(name="default"),
        params={"description": goal},
    )
    result = rt.execute(task)
    assert result.error is not None
    assert "circuit_open" in result.error
    assert result.metadata.get("gate_blocked") is True
    assert result.output is None


def test_run_from_goal_breaker_open_blocks() -> None:
    """A tripped breaker makes RecipeOrchestrator.run_from_goal() short-circuit with zero steps."""
    orch = RecipeOrchestrator(llm_client=None, strict_verification=False)
    goal = "blocked-orch-goal"
    for _ in range(3):
        orch._failure_breaker.on_failure(goal)
    assert orch._failure_breaker.is_open(goal) is True

    result = orch.run_from_goal(goal)
    assert result.status.value == "failed"
    assert "circuit_open" in result.errors[0]
    assert result.total_steps == 0
    assert len(result.step_results) == 0


def test_recipe_run_guard_chain_blocks_tripped_goal() -> None:
    """`mekong recipe run` guardian blocks goals whose breaker is OPEN / halted."""
    import src.cli.recipe_commands as rc

    goal = "recipe-run-blocked"
    for _ in range(3):
        rc._failure_breaker.on_failure(goal)
        rc._loop_controller.record_failure(goal)
    assert rc._failure_breaker.is_open(goal) is True
    assert rc._failure_breaker.can_attempt(goal) is False
    assert rc._loop_controller.should_stop_goal(goal) is True

    # Fresh goal passes the guardian (success path unaffected).
    fresh = "recipe-run-fresh"
    assert rc._failure_breaker.can_attempt(fresh) is True
    assert rc._loop_controller.should_stop_goal(fresh) is False

    # Record a failure then a success — outcome converges into breaker state.
    rc._loop_controller.record_failure(fresh)
    assert rc._loop_controller.get_tracker(fresh).consecutive_failures == 1
    rc._loop_controller.record_success(fresh)
    assert rc._loop_controller.get_tracker(fresh).consecutive_failures == 0

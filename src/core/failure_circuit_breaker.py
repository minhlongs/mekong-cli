# Mekong CLI — AI-Powered Business Operations for Vietnam
# MIT License. Copyright (c) 2026 MekongMind. See LICENSE file.

"""
Mekong CLI - Failure Circuit Breaker.

System-wide circuit breaker that tracks per-goal failure counts and trips
open when a goal exceeds its failure threshold, blocking further attempts
until the recovery timeout elapses.  Distinct from the per-service
``CircuitBreaker`` in ``circuit_breaker.py``: this one is keyed by goal and
integrates with the autonomous loop controller.

Usage:
    from src.core.failure_circuit_breaker import FailureCircuitBreaker

    breaker = FailureCircuitBreaker(
        failure_threshold=3,
        recovery_timeout=300.0,  # 5 minutes
    )
    if not breaker.can_attempt("my_goal"):
        ...  # blocked until recovery
    try:
        run_goal("my_goal")
        breaker.on_success("my_goal")
    except Exception as exc:
        breaker.on_failure("my_goal", exc)
        raise
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from enum import Enum

logger = logging.getLogger(__name__)


class BreakerState(str, Enum):
    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


@dataclass
class GoalHealth:
    """Per-goal failure / health state."""

    goal: str
    consecutive_failures: int = 0
    total_failures: int = 0
    total_successes: int = 0
    last_failure_at: float = 0.0
    last_success_at: float = 0.0
    state: BreakerState = BreakerState.CLOSED
    trips: int = 0


class FailureCircuitBreaker:
    """Per-goal circuit breaker for the autonomous engine."""

    def __init__(
        self,
        failure_threshold: int = 3,
        recovery_timeout: float = 300.0,
        success_threshold: int = 1,
    ) -> None:
        self.failure_threshold = failure_threshold
        self.recovery_timeout = recovery_timeout
        self.success_threshold = success_threshold
        self._goals: dict[str, GoalHealth] = {}
        self._lock = None  # single-process loop; no threading needed

    # ── public API ────────────────────────────────────────────────────

    def can_attempt(self, goal: str) -> bool:
        """Return True if *goal* may be executed right now."""
        health = self._goals.get(goal)
        if health is None:
            return True

        if health.state is BreakerState.CLOSED:
            return True

        if health.state is BreakerState.HALF_OPEN:
            return True

        # OPEN — check recovery timeout
        if health.last_failure_at > 0:
            age = time.time() - health.last_failure_at
            if age >= self.recovery_timeout:
                health.state = BreakerState.HALF_OPEN
                logger.info(
                    "FailureCircuitBreaker: goal '%s' promoted to HALF_OPEN after %.0fs",
                    goal,
                    age,
                )
                return True
        return False

    def on_success(self, goal: str) -> None:
        """Record a successful execution for *goal*.

        Resets the consecutive-failure count and, if the breaker was OPEN or
        HALF_OPEN, closes it back to CLOSED so the goal can be retried.
        """
        health = self._get_or_create(goal)
        health.total_successes += 1
        health.last_success_at = time.time()
        health.consecutive_failures = 0

        if health.state in (BreakerState.OPEN, BreakerState.HALF_OPEN):
            health.state = BreakerState.CLOSED
            logger.info(
                "FailureCircuitBreaker: goal '%s' CLOSED after successful probe",
                goal,
            )

    def on_failure(self, goal: str, error: Exception | None = None) -> None:
        """Record a failed execution for *goal*, tripping OPEN when threshold reached."""
        health = self._get_or_create(goal)
        health.consecutive_failures += 1
        health.total_failures += 1
        health.last_failure_at = time.time()

        if error:
            logger.error(
                "FailureCircuitBreaker: goal '%s' failure #%d: %s",
                goal,
                health.consecutive_failures,
                error,
            )

        if health.state is BreakerState.HALF_OPEN:
            health.state = BreakerState.OPEN
            health.trips += 1
            logger.warning(
                "FailureCircuitBreaker: goal '%s' HALF_OPEN failure -> OPEN (trip #%d)",
                goal,
                health.trips,
            )
            return

        if health.state is BreakerState.CLOSED:
            if health.consecutive_failures >= self.failure_threshold:
                health.state = BreakerState.OPEN
                health.trips += 1
                logger.error(
                    "FailureCircuitBreaker: goal '%s' failure threshold reached (%d/%d) -> OPEN",
                    goal,
                    health.consecutive_failures,
                    self.failure_threshold,
                )

    def reset(self, goal: str) -> None:
        """Manually reset *goal* breaker to CLOSED."""
        health = self._goals.get(goal)
        if health is not None:
            health.state = BreakerState.CLOSED
            health.consecutive_failures = 0
            health.last_failure_at = 0.0
            logger.info("FailureCircuitBreaker: goal '%s' manually reset", goal)

    def reset_all(self) -> int:
        """Reset all goal breakers. Returns count reset."""
        count = len(self._goals)
        for health in self._goals.values():
            health.state = BreakerState.CLOSED
            health.consecutive_failures = 0
            health.last_failure_at = 0.0
        return count

    def get_health(self, goal: str) -> GoalHealth | None:
        return self._goals.get(goal)

    def get_all_health(self) -> dict[str, GoalHealth]:
        return dict(self._goals)

    def is_open(self, goal: str) -> bool:
        """Return True if *goal* breaker is currently OPEN (not HALF_OPEN)."""
        health = self._goals.get(goal)
        if health is None:
            return False
        return health.state is BreakerState.OPEN

    def _get_or_create(self, goal: str) -> GoalHealth:
        health = self._goals.get(goal)
        if health is None:
            health = GoalHealth(goal=goal)
            self._goals[goal] = health
        return health


__all__ = [
    "BreakerState",
    "FailureCircuitBreaker",
    "GoalHealth",
]

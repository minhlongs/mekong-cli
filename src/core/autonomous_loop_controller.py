# Mekong CLI — AI-Powered Business Operations for Vietnam
# MIT License. Copyright (c) 2026 MekongMind. See LICENSE file.

"""
Mekong CLI - Autonomous Loop Controller.

Bounds the autonomous PEV loop so a failing goal cannot replan or heal
forever.  Provides per-goal consecutive-failure tracking, a global replan
attempt counter, and a system-wide halt threshold.

Usage:
    from src.core.autonomous_loop_controller import AutonomousLoopController

    ctrl = AutonomousLoopController(
        max_consecutive_failures_per_goal=3,
        max_replan_attempts=3,
        system_halt_threshold=0.70,
    )
    if ctrl.should_halt_system(goal_history):
        ...
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass

logger = logging.getLogger(__name__)


@dataclass
class LoopGuardConfig:
    """Configuration for the autonomous loop guard."""

    max_consecutive_failures_per_goal: int = 3
    """Stop re-planning / re-healing a single goal after this many consecutive failures."""

    max_replan_attempts: int = 3
    """Maximum number of replan attempts per goal before giving up on that goal."""

    system_halt_threshold: float = 0.70
    """Halt the whole system when consecutive failures across all goals
    reach this fraction of recent cycles (0.0 = never, 1.0 = always)."""

    recovery_timeout_seconds: float = 300.0
    """Seconds after which a halted goal may be retried."""


@dataclass
class GoalFailureTracker:
    """Per-goal failure state."""

    goal: str
    consecutive_failures: int = 0
    replan_attempts: int = 0
    last_failure_at: float = 0.0
    last_success_at: float = 0.0
    halted: bool = False


class AutonomousLoopController:
    """Bounds the autonomous loop to prevent unbounded healing / replanning."""

    def __init__(self, config: LoopGuardConfig | None = None) -> None:
        self.config = config or LoopGuardConfig()
        self._goal_trackers: dict[str, GoalFailureTracker] = {}
        self._system_halted: bool = False
        self._total_cycles: int = 0
        self._total_failures: int = 0
        self._lock = None  # no threading needed; single-process loop

    # ── public API ────────────────────────────────────────────────────

    def record_success(self, goal: str) -> None:
        """Record a successful cycle for *goal* — resets its failure streak."""
        tracker = self._goal_trackers.get(goal)
        if tracker is None:
            tracker = GoalFailureTracker(goal=goal)
            self._goal_trackers[goal] = tracker
        tracker.consecutive_failures = 0
        tracker.last_success_at = time.time()
        tracker.halted = False
        self._total_cycles += 1

    def record_failure(self, goal: str) -> None:
        """Record a failed cycle for *goal*."""
        tracker = self._goal_trackers.get(goal)
        if tracker is None:
            tracker = GoalFailureTracker(goal=goal)
            self._goal_trackers[goal] = tracker
        tracker.consecutive_failures += 1
        tracker.last_failure_at = time.time()
        self._total_cycles += 1
        self._total_failures += 1

        if tracker.consecutive_failures >= self.config.max_consecutive_failures_per_goal:
            tracker.halted = True
            logger.warning(
                "AutonomousLoop: goal '%s' halted after %d consecutive failures",
                goal,
                tracker.consecutive_failures,
            )

    def record_replan(self, goal: str) -> bool:
        """Record a replan attempt for *goal*. Returns True if replanning is allowed."""
        tracker = self._goal_trackers.get(goal)
        if tracker is None:
            tracker = GoalFailureTracker(goal=goal)
            self._goal_trackers[goal] = tracker

        if tracker.replan_attempts >= self.config.max_replan_attempts:
            logger.warning(
                "AutonomousLoop: goal '%s' replan limit reached (%d/%d) — rejecting replan",
                goal,
                tracker.replan_attempts,
                self.config.max_replan_attempts,
            )
            return False

        tracker.replan_attempts += 1
        return True

    def should_stop_goal(self, goal: str) -> bool:
        """Return True if *goal* should no longer be retried or replanned."""
        tracker = self._goal_trackers.get(goal)
        if tracker is None:
            return False
        return tracker.halted or tracker.consecutive_failures >= self.config.max_consecutive_failures_per_goal

    def can_replan(self, goal: str) -> bool:
        """Return True if *goal* may be replanned."""
        if self._system_halted:
            return False
        if self.should_stop_goal(goal):
            return False
        return self.record_replan(goal)

    def should_halt_system(self, recent_cycle_results: list[bool] | None = None) -> bool:
        """Return True if the whole autonomous system should halt.

        Uses the fraction of failures in recent cycles when provided,
        otherwise falls back to the all-time failure ratio.
        """
        if self._system_halted:
            return True

        if recent_cycle_results is not None and recent_cycle_results:
            failures = sum(1 for ok in recent_cycle_results if not ok)
            ratio = failures / len(recent_cycle_results)
        elif self._total_cycles > 0:
            ratio = self._total_failures / self._total_cycles
        else:
            ratio = 0.0

        if ratio >= self.config.system_halt_threshold:
            self._system_halted = True
            logger.error(
                "AutonomousLoop: SYSTEM HALTED — failure ratio %.0f%% >= threshold %.0f%%",
                ratio * 100,
                self.config.system_halt_threshold * 100,
            )
            return True

        return False

    def is_system_halted(self) -> bool:
        return self._system_halted

    def reset_goal(self, goal: str) -> None:
        """Manually reset failure state for *goal* (e.g. after human intervention)."""
        tracker = self._goal_trackers.get(goal)
        if tracker is not None:
            tracker.consecutive_failures = 0
            tracker.replan_attempts = 0
            tracker.halted = False
            tracker.last_failure_at = 0.0

    def reset_system(self) -> None:
        """Clear all per-goal trackers and un-halt the system."""
        self._goal_trackers.clear()
        self._system_halted = False
        self._total_cycles = 0
        self._total_failures = 0

    def get_tracker(self, goal: str) -> GoalFailureTracker | None:
        return self._goal_trackers.get(goal)

    def get_all_trackers(self) -> dict[str, GoalFailureTracker]:
        return dict(self._goal_trackers)


__all__ = [
    "AutonomousLoopController",
    "GoalFailureTracker",
    "LoopGuardConfig",
]

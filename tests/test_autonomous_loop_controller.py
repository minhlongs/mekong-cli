"""Tests for AutonomousLoopController and FailureCircuitBreaker."""

from __future__ import annotations

import src.core.autonomous_loop_controller as alc
import src.core.failure_circuit_breaker as fcb


class TestAutonomousLoopController:
    def setup_method(self):
        self.ctrl = alc.AutonomousLoopController(
            alc.LoopGuardConfig(
                max_consecutive_failures_per_goal=3,
                max_replan_attempts=3,
                system_halt_threshold=0.70,
            )
        )

    def test_record_success_resets_failures(self):
        self.ctrl.record_failure("g1")
        self.ctrl.record_failure("g1")
        self.ctrl.record_success("g1")
        t = self.ctrl.get_tracker("g1")
        assert t.consecutive_failures == 0
        assert self.ctrl.should_stop_goal("g1") is False

    def test_consecutive_failures_halt_goal(self):
        for _ in range(3):
            self.ctrl.record_failure("g1")
        assert self.ctrl.should_stop_goal("g1") is True
        t = self.ctrl.get_tracker("g1")
        assert t.halted is True

    def test_can_replan_respects_limit(self):
        for _ in range(3):
            assert self.ctrl.can_replan("g1") is True
        assert self.ctrl.can_replan("g1") is False

    def test_should_halt_system_threshold(self):
        # 7 failures out of 10 = 0.70 >= threshold
        results = [False] * 7 + [True] * 3
        assert self.ctrl.should_halt_system(results) is True
        assert self.ctrl.is_system_halted() is True

    def test_should_halt_system_below_threshold(self):
        results = [False] * 6 + [True] * 4
        assert self.ctrl.should_halt_system(results) is False

    def test_reset_goal_clears_state(self):
        for _ in range(3):
            self.ctrl.record_failure("g1")
        self.ctrl.reset_goal("g1")
        assert self.ctrl.should_stop_goal("g1") is False


class TestFailureCircuitBreaker:
    def setup_method(self):
        self.breaker = fcb.FailureCircuitBreaker(
            failure_threshold=3,
            recovery_timeout=0.1,
            success_threshold=1,
        )

    def test_can_attempt_fresh_goal(self):
        assert self.breaker.can_attempt("g1") is True

    def test_trips_open_after_threshold(self):
        for _ in range(3):
            self.breaker.on_failure("g1")
        assert self.breaker.is_open("g1") is True
        assert self.breaker.can_attempt("g1") is False

    def test_on_success_closes_breaker(self):
        for _ in range(3):
            self.breaker.on_failure("g1")
        assert self.breaker.is_open("g1") is True
        self.breaker.on_success("g1")
        assert self.breaker.is_open("g1") is False

    def test_reset_all(self):
        self.breaker.on_failure("g1")
        self.breaker.on_failure("g2")
        assert self.breaker.reset_all() == 2
        assert self.breaker.is_open("g1") is False

    def test_get_health(self):
        self.breaker.on_failure("g1")
        h = self.breaker.get_health("g1")
        assert h.consecutive_failures == 1

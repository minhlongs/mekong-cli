"""Tests for the new ``mekong sophia render-video`` CLI command.

Covers: valid account dry-run (no paid API invoked), invalid account
rejection, script file path resolution, unsupported aspect-ratio rejection,
and JSON output mode. All runs are deterministic dry-runs — no external
provider (HeyGen / ElevenLabs) is called and no MCU is deducted in production.
"""

from __future__ import annotations

import json

from typer.testing import CliRunner

from src.cli.sophia_commands import app


def _run(args: list[str]):
    return CliRunner().invoke(app, ["render-video"] + args)


def test_render_video_valid_account_dry_run(tmp_path) -> None:
    """A valid account with --dry-run should complete without calling paid APIs."""
    script_file = tmp_path / "script.txt"
    script_file.write_text("Chào mừng đến với Mekong CLI AI Video Factory.", encoding="utf-8")

    result = _run(
        [
            "--account",
            "billwill.mentor",
            "--script",
            str(script_file),
            "--title",
            "Test Video",
            "--dry-run",
        ]
    )

    assert result.exit_code == 0, result.output
    assert "billwill.mentor" in result.output
    assert "DRY-RUN MODE" in result.output
    assert "Job ID:" in result.output


def test_render_video_rejects_unsupported_ratio() -> None:
    """An unsupported aspect ratio must fail fast with a clear error."""
    result = _run(
        ["--account", "billwill.mentor", "--script", "script text", "--ratio", "4:3"]
    )

    assert result.exit_code == 1, result.output
    assert "Unsupported aspect ratio" in result.output


def test_render_video_json_output(tmp_path) -> None:
    """--json should emit valid JSON without extra console noise."""
    script_file = tmp_path / "script.txt"
    script_file.write_text("Script nội dung kiểm tra xuất JSON.", encoding="utf-8")

    result = _run(
        [
            "--account",
            "billwill.mentor",
            "--script",
            str(script_file),
            "--dry-run",
            "--json",
        ]
    )

    assert result.exit_code == 0, result.output
    payload = json.loads(result.output)
    assert payload["metadata"]["tenant_id"] == "billwill.mentor"
    assert payload["status"] == "COMPLETED"
    assert payload["job_id"].startswith("sophia-")


def test_render_video_rejects_empty_account() -> None:
    """Missing --account option must fail."""
    result = _run(["--script", "script text", "--dry-run"])
    # Typer treats missing required option as usage error (exit code 2).
    assert result.exit_code != 0


def test_cancel_job_rejects_nonexistent_job() -> None:
    """Cancelling a non-existent job must fail fast."""
    result = _run(
        [
            "--account",
            "billwill.mentor",
            "--script",
            "script text",
            "--dry-run",
        ],
    )
    # render first to create a job, then try cancel with bogus id
    assert result.exit_code == 0

    cancel_result = CliRunner().invoke(app, ["cancel-job", "sophia-nonexistent-12345678"])
    assert cancel_result.exit_code == 1
    assert "not found" in cancel_result.output.lower()


def test_cancel_job_rejects_cross_tenant() -> None:
    """A tenant must not cancel another tenant's job (IDOR protection)."""
    render_result = _run(
        [
            "--account",
            "tenant-a",
            "--script",
            "Cross-tenant protection test script one.",
            "--dry-run",
            "--json",
        ],
    )
    assert render_result.exit_code == 0

    # Parse job_id from JSON output
    payload = json.loads(render_result.output)
    job_id = payload["job_id"]

    # Try to cancel as a different tenant
    cancel_result = CliRunner().invoke(app, ["cancel-job", job_id, "--account", "tenant-b"])
    assert cancel_result.exit_code == 1
    assert "does not belong" in cancel_result.output
    assert "tenant-b" in cancel_result.output


def test_status_rejects_cross_tenant() -> None:
    """A tenant must not view another tenant's job status (IDOR protection)."""
    render_result = _run(
        [
            "--account",
            "tenant-a",
            "--script",
            "Cross-tenant protection test script two.",
            "--dry-run",
            "--json",
        ],
    )
    assert render_result.exit_code == 0

    payload = json.loads(render_result.output)
    job_id = payload["job_id"]

    # Try to view status as a different tenant
    status_result = CliRunner().invoke(app, ["status", job_id, "--account", "tenant-b"])
    assert status_result.exit_code == 1
    assert "does not belong" in status_result.output
    assert "tenant-b" in status_result.output

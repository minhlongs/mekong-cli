# Mekong CLI — AI-Powered Business Operations for Vietnam
# MIT License. Copyright (c) 2026 MekongMind. See LICENSE file.

"""
Sophia AI Video Factory — top-level CLI surface.

Wires the existing ``SophiaVideoService`` (``src/services/sophia_video_service.py``)
into the Mekong CLI as a standalone sub-app so an account can trigger a video
render without touching the already-wired ``tools video`` sub-commands.

Usage:
    mekong sophia render-video --account billwill.mentor --script "..." --dry-run
"""

from __future__ import annotations

import json
from pathlib import Path

import typer
from rich.console import Console
from rich.panel import Panel
from rich.table import Table

from src.core.scoped_credential_vault import ScopedCredentialVault
from src.services.sophia_video_service import (
    AspectRatio,
    JobStatus,
    SOPHIA_PLUGIN_ID,
    SophiaVideoService,
    VideoRenderRequest,
)

app = typer.Typer(
    name="sophia",
    help="Sophia AI — AI video render and affiliate studio",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode="rich",
)

console = Console()


def _resolve_script(script_or_path: str) -> str:
    """Resolve *script_or_path* as inline text or contents of an existing file."""
    trimmed = script_or_path.strip()
    if trimmed.startswith("-"):
        console.print(f"[red]❌ Invalid script argument or option flag: {trimmed}[/red]")
        raise typer.Exit(code=1)

    potential = Path(trimmed)
    if len(trimmed) < 256 and potential.is_file():
        try:
            return potential.read_text(encoding="utf-8")
        except Exception as exc:  # noqa: BLE001
            console.print(f"[red]❌ Failed to read script file '{trimmed}': {exc}[/red]")
            raise typer.Exit(code=1)

    return trimmed


@app.command(name="render-video")
def render_video(
    account: str = typer.Option(
        ...,
        "--account",
        "-a",
        help="Sophia account / tenant ID (e.g. billwill.mentor)",
    ),
    script: str = typer.Option(
        ...,
        "--script",
        "-s",
        help="Script narration text or path to .txt/.md file",
    ),
    title: str = typer.Option("Sophia Video", "--title", "-t", help="Video title or slug"),
    avatar: str = typer.Option("sophia-anchor-vi-01", "--avatar", "-A", help="Avatar presenter ID"),
    voice: str = typer.Option("elevenlabs-vi-hoang-01", "--voice", "-v", help="Voice model ID"),
    ratio: str = typer.Option("9:16", "--ratio", "-r", help="Aspect ratio: 9:16, 16:9, 1:1"),
    template: str = typer.Option("news_anchor", "--template", help="Composition template ID"),
    dna: str | None = typer.Option(None, "--dna", help="Approved Design DNA name"),
    dry_run: bool = typer.Option(False, "--dry-run", help="Simulate without invoking paid APIs"),
    json_output: bool = typer.Option(False, "--json", help="Emit result as JSON"),
) -> None:
    """Render an AI avatar video for *account* and persist the job record."""
    try:
        content = _resolve_script(script)

        try:
            aspect_ratio_enum = AspectRatio(ratio)
        except ValueError:
            console.print(
                f"[red]❌ Unsupported aspect ratio: '{ratio}'. Supported: 9:16, 16:9, 1:1[/red]"
            )
            raise typer.Exit(code=1)

        req = VideoRenderRequest(
            title=title,
            script=content,
            avatar_id=avatar,
            voice_id=voice,
            aspect_ratio=aspect_ratio_enum,
            template=template,
            design_dna_name=dna,
            tenant_id=account,
            dry_run=dry_run,
            subtitles_enabled=True,
        )

        if not json_output:
            console.print(
                f"[bold cyan]🎬 Initiating Sophia Video Render for '{account}'...[/bold cyan]"
            )
            if dry_run:
                console.print("[yellow]🧪 DRY-RUN MODE: no paid API invoked[/yellow]")

        service = SophiaVideoService()
        result = service.render_video(req)

        if json_output:
            typer.echo(result.model_dump_json(indent=2))
            return

        if result.status == JobStatus.COMPLETED:
            console.print(
                Panel(
                    f"[green]✅ Video Render Completed Successfully![/green]\n\n"
                    f"[bold]Account:[/bold] {account}\n"
                    f"[bold]Job ID:[/bold] {result.job_id}\n"
                    f"[bold]Status:[/bold] {result.status.value}\n"
                    f"[bold]Duration:[/bold] {result.duration_seconds:.1f}s\n"
                    f"[bold]Credits Used:[/bold] {result.credits_used} MCU\n"
                    f"[bold]Aspect Ratio:[/bold] {result.aspect_ratio}\n"
                    f"[bold]Presenter:[/bold] {result.avatar_id} ({result.voice_id})\n"
                    f"[bold]Design DNA:[/bold] {result.design_dna_applied or 'Default'}\n"
                    f"[bold]Artifact:[/bold] {result.local_artifact_path or result.video_url}",
                    title="Sophia Video Generation Result",
                    border_style="green",
                )
            )
        else:
            console.print(
                Panel(
                    f"[red]❌ Video Render Failed[/red]\n\n"
                    f"[bold]Account:[/bold] {account}\n"
                    f"[bold]Job ID:[/bold] {result.job_id}\n"
                    f"[bold]Status:[/bold] {result.status.value}\n"
                    f"[bold]Error:[/bold] {result.error or 'Unknown render failure'}\n"
                    f"[bold]Aspect Ratio:[/bold] {result.aspect_ratio}\n"
                    f"[bold]Presenter:[/bold] {result.avatar_id} ({result.voice_id})",
                    title="Sophia Video Generation Result",
                    border_style="red",
                )
            )

    except typer.Exit:
        raise
    except ValueError as val_err:
        console.print(f"[red]❌ Validation Error: {val_err}[/red]")
        raise typer.Exit(code=1)
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Sophia Video Generation Failed: {exc}[/red]")
        raise typer.Exit(code=1)


@app.command(name="list-jobs")
def list_jobs(
    account: str = typer.Option(
        "default",
        "--account",
        "-a",
        help="Sophia account / tenant ID (e.g. billwill.mentor)",
    ),
    limit: int = typer.Option(20, "--limit", "-l", help="Maximum number of jobs to show"),
    json_output: bool = typer.Option(False, "--json", help="Emit result as JSON"),
) -> None:
    """List recently generated video jobs for *account*."""
    try:
        service = SophiaVideoService()
        jobs = service.list_jobs(tenant_id=account, limit=limit)

        if json_output:
            payload = [
                {
                    "job_id": j.job_id,
                    "title": j.title,
                    "status": j.status.value,
                    "aspect_ratio": j.aspect_ratio,
                    "credits_used": j.credits_used,
                    "created_at": j.created_at,
                    "local_artifact_path": j.local_artifact_path,
                }
                for j in jobs
            ]
            typer.echo(json.dumps(payload, indent=2, ensure_ascii=False))
            return

        if not jobs:
            console.print(f"[yellow]📭 No video jobs found for account '{account}'[/yellow]")
            return

        table = Table(title=f"Sophia Video Jobs — Account: {account}")
        table.add_column("Job ID", style="cyan", no_wrap=True)
        table.add_column("Title", style="white")
        table.add_column("Status", style="green")
        table.add_column("Ratio", style="magenta")
        table.add_column("MCU", style="yellow", justify="right")
        table.add_column("Created", style="dim")

        for j in jobs:
            table.add_row(
                j.job_id,
                j.title,
                j.status.value,
                j.aspect_ratio,
                str(j.credits_used),
                j.created_at[:16],
            )

        console.print(table)

    except typer.Exit:
        raise
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Failed to list jobs: {exc}[/red]")
        raise typer.Exit(code=1)


@app.command(name="status")
def job_status(
    job_id: str = typer.Argument(..., help="Sophia video job ID (e.g. sophia-xxx...)"),
    account: str = typer.Option(
        "default",
        "--account",
        "-a",
        help="Sophia account / tenant ID (e.g. billwill.mentor)",
    ),
    json_output: bool = typer.Option(False, "--json", help="Emit result as JSON"),
) -> None:
    """Show status of a video render *job_id* for *account*."""
    try:
        service = SophiaVideoService()
        result = service.get_job_status(job_id, tenant_id=account)

        if json_output:
            typer.echo(result.model_dump_json(indent=2, ensure_ascii=False))
            return

        console.print(
            Panel(
                f"[bold]Job ID:[/bold] {result.job_id}\n"
                f"[bold]Status:[/bold] {result.status.value}\n"
                f"[bold]Progress:[/bold] {result.progress}%\n"
                f"[bold]Duration:[/bold] {result.duration_seconds:.1f}s\n"
                f"[bold]Credits:[/bold] {result.credits_used} MCU\n"
                f"[bold]Ratio:[/bold] {result.aspect_ratio}\n"
                f"[bold]Presenter:[/bold] {result.avatar_id}\n"
                f"[bold]Voice:[/bold] {result.voice_id}\n"
                f"[bold]Artifact:[/bold] {result.local_artifact_path or result.video_url or '—'}\n"
                f"{f'[red]Error:[/red] {result.error}' if result.error else ''}",
                title=f"Sophia Video Job Status — {job_id}",
                border_style="blue",
            )
        )

    except FileNotFoundError as exc:
        console.print(f"[red]❌ {exc}[/red]")
        raise typer.Exit(code=1)
    except typer.Exit:
        raise
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Failed to get job status: {exc}[/red]")
        raise typer.Exit(code=1)


@app.command(name="cancel-job")
def cancel_job(
    job_id: str = typer.Argument(..., help="Sophia video job ID to cancel"),
    account: str = typer.Option(
        "default",
        "--account",
        "-a",
        help="Sophia account / tenant ID (e.g. billwill.mentor)",
    ),
    json_output: bool = typer.Option(False, "--json", help="Emit result as JSON"),
) -> None:
    """Cancel a video render *job_id* (only if SUBMITTED or PROCESSING) for *account*."""
    try:
        service = SophiaVideoService()
        result = service.cancel_job(job_id, tenant_id=account)

        if json_output:
            typer.echo(result.model_dump_json(indent=2, ensure_ascii=False))
            return

        console.print(
            Panel(
                f"[bold]Job ID:[/bold] {result.job_id}\n"
                f"[bold]Status:[/bold] {result.status.value}\n"
                f"[bold]Error:[/bold] {result.error or '—'}\n"
                f"[bold]Cancelled at:[/bold] {result.completed_at or '—'}",
                title=f"Sophia Video Job Cancelled — {job_id}",
                border_style="red",
            )
        )

    except (FileNotFoundError, ValueError) as exc:
        console.print(f"[red]❌ {exc}[/red]")
        raise typer.Exit(code=1)
    except typer.Exit:
        raise
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Failed to cancel job: {exc}[/red]")
        raise typer.Exit(code=1)


@app.command(name="api-key-store")
def api_key_store(
    provider: str = typer.Argument(..., help="Provider: elevenlabs or did"),
    api_key: str = typer.Argument(..., help="API key value (never printed)"),
    account: str = typer.Option(
        "default",
        "--account",
        "-a",
        help="Sophia account / tenant ID (e.g. billwill.mentor)",
    ),
) -> None:
    """Store a provider API key in the scoped credential vault (file-system storage, access-controlled by tenant scope)."""
    try:
        vault = ScopedCredentialVault(owner="cli")
        vault.store(SOPHIA_PLUGIN_ID, provider, api_key, scope=account)
        console.print(
            f"[green]✅ API key stored for provider '{provider}' (account: {account})[/green]\n"
            f"[dim]Key is stored in ~/.mekong/vault/ for account {account} and never logged.[/dim]"
        )
    except typer.Exit:
        raise
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Failed to store API key: {exc}[/red]")
        raise typer.Exit(code=1)


@app.command(name="api-key-list")
def api_key_list(
    account: str = typer.Option(
        "default",
        "--account",
        "-a",
        help="Sophia account / tenant ID (e.g. billwill.mentor)",
    ),
) -> None:
    """List stored provider credentials (masked) for *account*."""
    try:
        vault = ScopedCredentialVault(owner="cli")
        entries = vault.list_credentials(SOPHIA_PLUGIN_ID, scope=account)

        if not entries:
            console.print("[yellow]📭 No API keys stored for Sophia plugin[/yellow]")
            return

        table = Table(title=f"Sophia Credentials — Account: {account}")
        table.add_column("Provider", style="cyan")
        table.add_column("Status", style="green")
        table.add_column("Stored At", style="dim")

        for e in entries:
            masked = (e.api_key[:4] + "…" + e.api_key[-4:]) if len(e.api_key or "") > 8 else "****"
            table.add_row(
                e.provider,
                f"{masked} ({'expired' if e.is_expired else 'active'})",
                e.stored_at.strftime("%Y-%m-%d %H:%M") if e.stored_at else "—",
            )

        console.print(table)

    except typer.Exit:
        raise
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Failed to list credentials: {exc}[/red]")
        raise typer.Exit(code=1)


@app.command(name="api-key-revoke")
def api_key_revoke(
    provider: str = typer.Argument(..., help="Provider: elevenlabs or did"),
    account: str = typer.Option(
        "default",
        "--account",
        "-a",
        help="Sophia account / tenant ID (e.g. billwill.mentor)",
    ),
) -> None:
    """Revoke (delete) a stored provider API key for *account*."""
    try:
        vault = ScopedCredentialVault(owner="cli")
        existed = vault.revoke(SOPHIA_PLUGIN_ID, provider, scope=account)
        if existed:
            console.print(
                f"[green]✅ API key revoked for provider '{provider}' (account: {account})[/green]"
            )
        else:
            console.print(
                f"[yellow]⚠️ No API key found for provider '{provider}'[/yellow]"
            )
    except typer.Exit:
        raise
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Failed to revoke API key: {exc}[/red]")
        raise typer.Exit(code=1)


__all__ = ["app"]

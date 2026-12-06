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

from pathlib import Path

import typer
from rich.console import Console
from rich.panel import Panel

from src.services.sophia_video_service import (
    AspectRatio,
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

    except typer.Exit:
        raise
    except ValueError as val_err:
        console.print(f"[red]❌ Validation Error: {val_err}[/red]")
        raise typer.Exit(code=1)
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]❌ Sophia Video Generation Failed: {exc}[/red]")
        raise typer.Exit(code=1)


__all__ = ["app"]

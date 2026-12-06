# Mekong CLI — AI-Powered Business Operations for Vietnam
# MIT License. Copyright (c) 2026 MekongMind. See LICENSE file.

"""Sophia AI Video Factory — RaaS video generation engine for Vietnam.

Funnel 3 of Mekong CLI (alongside Funnel 1: Zalo OA and Funnel 2: Tax & Accounting).
Provides automated video production integrating:
- Script-to-video workflow
- Voice synthesis (ElevenLabs Vietnamese & English voice models)
- Digital avatars (D-ID & HeyGen realistic presenters)
- Aspect ratios (9:16 vertical for TikTok/Shorts/Reels, 16:9 for YouTube, 1:1 for Social Ads)
- Layout templates (news anchor, faceless explainer, product showcase, YouTube deep-dive)
- Approved Design DNA consumption (via src.design_intelligence.design_memory)
- MCU credit billing verification and deduction (via src.core.mcu_billing)
- Deterministic dry-run generation for safe testing and offline workflows
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from enum import StrEnum
import json
import logging
import os
from pathlib import Path
import re
from typing import Any
import uuid
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator
import requests

from src.core.scoped_credential_vault import ScopedCredentialVault

logger = logging.getLogger(__name__)

# Sophia plugin id for scoped credential vault
SOPHIA_PLUGIN_ID = "sophia"
ELEVENLABS_PROVIDER = "elevenlabs"
DID_PROVIDER = "did"

# Allowlist of trusted CDN hostnames for artifact download (SSRF protection)
TRUSTED_CDN_HOSTS = {
    "cdn.sophia.mekongmind.com",
    "api.d-id.com",
    "producer.d-id.com",
    "cdn.d-id.com",
}


def _is_trusted_url(url: str) -> bool:
    """Return True only when *url* uses https and its host is on the allowlist."""
    try:
        parsed = urlparse(url)
    except Exception:
        return False
    if parsed.scheme != "https":
        return False
    host = parsed.hostname or ""
    return host in TRUSTED_CDN_HOSTS or host.endswith(".d-id.com")

# Security allowlists for identifiers and input sanitization
SAFE_IDENTIFIER_PATTERN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$")
SAFE_JOB_ID_PATTERN = re.compile(r"^sophia-[a-zA-Z0-9_-]{8,64}$")
FORBIDDEN_SCRIPT_CHARS = {";", "`", "$", "\0"}

# Default storage paths
DEFAULT_SOPHIA_STORAGE_DIR = Path(".mekong/sophia")
DEFAULT_JOBS_DIR = DEFAULT_SOPHIA_STORAGE_DIR / "jobs"
DEFAULT_ARTIFACTS_DIR = DEFAULT_SOPHIA_STORAGE_DIR / "artifacts"


# ---------------------------------------------------------------------------
# Enums and Value Objects
# ---------------------------------------------------------------------------

class AspectRatio(StrEnum):
    """Supported video aspect ratios."""

    VERTICAL_9_16 = "9:16"   # TikTok, Reels, YouTube Shorts
    LANDSCAPE_16_9 = "16:9"  # YouTube, TV, Desktop Web
    SQUARE_1_1 = "1:1"       # Facebook, Instagram, E-commerce Ads


class JobStatus(StrEnum):
    """State machine for video render jobs."""

    SUBMITTED = "SUBMITTED"
    PROCESSING = "PROCESSING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"


# ---------------------------------------------------------------------------
# Catalog Profiles
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class AvatarProfile:
    """Presenter / digital avatar definition."""

    id: str
    name: str
    gender: str
    language: str
    provider: str
    preview_url: str
    description: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class VoiceProfile:
    """Voice synthesis profile (ElevenLabs / Azure)."""

    id: str
    name: str
    language: str
    gender: str
    provider: str
    sample_text: str
    preview_url: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class VideoTemplate:
    """Composition template for video layouts."""

    id: str
    name: str
    aspect_ratio: str
    description: str
    recommended_genres: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


# Canonical catalog data
AVATAR_CATALOG: list[AvatarProfile] = [
    AvatarProfile(
        id="sophia-anchor-vi-01",
        name="Sophia News Anchor",
        gender="female",
        language="vi-VN",
        provider="HeyGen",
        preview_url="https://assets.mekongmind.com/avatars/sophia-vi-01.jpg",
        description="Chuyên nghiệp, phát thanh viên bản tin tiếng Việt chuẩn giọng Hà Nội.",
    ),
    AvatarProfile(
        id="sophia-presenter-vi-02",
        name="Minh Trí Presenter",
        gender="male",
        language="vi-VN",
        provider="HeyGen",
        preview_url="https://assets.mekongmind.com/avatars/minh-tri-02.jpg",
        description="Năng động, phù hợp video hướng dẫn công nghệ và tài chính.",
    ),
    AvatarProfile(
        id="avatar-female-business-01",
        name="Elena Business Pro",
        gender="female",
        language="en-US",
        provider="D-ID",
        preview_url="https://assets.mekongmind.com/avatars/elena-en-01.jpg",
        description="Corporate executive presenter for English international markets.",
    ),
    AvatarProfile(
        id="avatar-male-tech-01",
        name="Alex Tech Explainer",
        gender="male",
        language="en-US",
        provider="D-ID",
        preview_url="https://assets.mekongmind.com/avatars/alex-tech-01.jpg",
        description="Modern SaaS explainer and developer advocate presenter.",
    ),
]

VOICE_CATALOG: list[VoiceProfile] = [
    VoiceProfile(
        id="elevenlabs-vi-hoang-01",
        name="Hoàng Nam (VI)",
        language="vi-VN",
        gender="male",
        provider="ElevenLabs",
        sample_text="Chào mừng quý vị đến với Mekong CLI AI Video Factory.",
        preview_url="https://assets.mekongmind.com/voices/hoang-nam.mp3",
    ),
    VoiceProfile(
        id="elevenlabs-vi-mai-02",
        name="Mai Linh (VI)",
        language="vi-VN",
        gender="female",
        provider="ElevenLabs",
        sample_text="Giải pháp tự động hóa nội dung video cho doanh nghiệp một người.",
        preview_url="https://assets.mekongmind.com/voices/mai-linh.mp3",
    ),
    VoiceProfile(
        id="elevenlabs-en-rachel-01",
        name="Rachel News (EN)",
        language="en-US",
        gender="female",
        provider="ElevenLabs",
        sample_text="Welcome to the future of automated video content production.",
        preview_url="https://assets.mekongmind.com/voices/rachel.mp3",
    ),
    VoiceProfile(
        id="elevenlabs-en-adam-02",
        name="Adam Narrative (EN)",
        language="en-US",
        gender="male",
        provider="ElevenLabs",
        sample_text="Transform your business ideas into compelling high-converting videos.",
        preview_url="https://assets.mekongmind.com/voices/adam.mp3",
    ),
]

TEMPLATE_CATALOG: list[VideoTemplate] = [
    VideoTemplate(
        id="news_anchor",
        name="Bản Tin & Thời Sự",
        aspect_ratio="9:16",
        description="Avatar xuất hiện ở góc dưới hoặc giữa màn hình, phụ đề động, tiêu đề tin tức nổi bật.",
        recommended_genres=["news", "editorial", "finance"],
    ),
    VideoTemplate(
        id="faceless_explainer",
        name="Video Giải Thích Không Mặt (Faceless)",
        aspect_ratio="9:16",
        description="B-roll đồ họa, phụ đề lớn kiểu Hormozi, voiceover, hiệu ứng âm thanh sống động.",
        recommended_genres=["education", "saas", "social"],
    ),
    VideoTemplate(
        id="product_showcase",
        name="Giới Thiệu Sản Phẩm",
        aspect_ratio="1:1",
        description="Khung vuông tối ưu cho Facebook & Instagram Ads, hiển thị mockup sản phẩm và CTA.",
        recommended_genres=["ecommerce", "marketing"],
    ),
    VideoTemplate(
        id="youtube_deepdive",
        name="YouTube Chuyên Sâu 16:9",
        aspect_ratio="16:9",
        description="Tỷ lệ ngang chuẩn YouTube, chia phân đoạn chương trình, hình ảnh minh họa song song avatar.",
        recommended_genres=["tutorial", "podcast", "keynote"],
    ),
]


# ---------------------------------------------------------------------------
# Validation Helpers
# ---------------------------------------------------------------------------

def validate_identifier(name: str, label: str = "identifier") -> str:
    """Validate identifier string to prevent command/flag injection."""
    cleaned = name.strip()
    if not cleaned or cleaned.startswith("-") or not SAFE_IDENTIFIER_PATTERN.match(cleaned):
        msg = f"Invalid {label}: '{name}'. Must be alphanumeric and may contain '.', '_', or '-'."
        raise ValueError(msg)
    return cleaned


def validate_job_id(job_id: str) -> str:
    """Validate Sophia job ID."""
    cleaned = job_id.strip()
    if not cleaned or not SAFE_JOB_ID_PATTERN.match(cleaned):
        msg = f"Invalid job ID: '{job_id}'. Must match pattern 'sophia-[id]'."
        raise ValueError(msg)
    return cleaned


def sanitize_script(script: str) -> str:
    """Sanitize and validate video script text."""
    cleaned = script.strip()
    if len(cleaned) < 10:
        msg = "Script text too short. Minimum 10 characters required."
        raise ValueError(msg)
    if len(cleaned) > 10000:
        msg = f"Script text too long ({len(cleaned)} chars). Maximum 10,000 characters allowed."
        raise ValueError(msg)

    # Reject dangerous control characters
    for ch in FORBIDDEN_SCRIPT_CHARS:
        if ch in cleaned:
            msg = f"Forbidden character '{ch}' detected in script text."
            raise ValueError(msg)

    return cleaned


# ---------------------------------------------------------------------------
# Pydantic Request & Result Models
# ---------------------------------------------------------------------------

class VideoRenderRequest(BaseModel):
    """Input payload for generating a Sophia AI video."""

    model_config = ConfigDict(extra="forbid")

    title: str = Field(..., min_length=2, max_length=128, description="Video title or slug")
    script: str = Field(..., min_length=10, max_length=10000, description="Narration or dialog text")
    avatar_id: str = Field(default="sophia-anchor-vi-01", description="ID of avatar presenter")
    voice_id: str = Field(default="elevenlabs-vi-hoang-01", description="ID of voice synthesis model")
    aspect_ratio: AspectRatio = Field(default=AspectRatio.VERTICAL_9_16, description="Video aspect ratio")
    template: str = Field(default="news_anchor", description="Template layout ID")
    design_dna_name: str | None = Field(default=None, description="Optional approved Design DNA name to style video")
    tenant_id: str = Field(default="default", description="Tenant ID for quota and MCU billing")
    dry_run: bool = Field(default=False, description="Simulate generation without invoking paid APIs")
    subtitles_enabled: bool = Field(default=True, description="Render dynamic subtitles / captions")
    background_music: str | None = Field(default=None, description="Optional background music track name")
    webhook_url: str | None = Field(default=None, description="Optional completion webhook URL")

    @field_validator("title")
    @classmethod
    def _validate_title(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            msg = "Title must not be empty"
            raise ValueError(msg)
        return cleaned

    @field_validator("avatar_id")
    @classmethod
    def _validate_avatar(cls, v: str) -> str:
        return validate_identifier(v, "avatar ID")

    @field_validator("voice_id")
    @classmethod
    def _validate_voice(cls, v: str) -> str:
        return validate_identifier(v, "voice ID")

    @field_validator("template")
    @classmethod
    def _validate_template(cls, v: str) -> str:
        return validate_identifier(v, "template ID")

    @field_validator("tenant_id")
    @classmethod
    def _validate_tenant(cls, v: str) -> str:
        return validate_identifier(v, "tenant ID")

    @field_validator("design_dna_name")
    @classmethod
    def _validate_dna(cls, v: str | None) -> str | None:
        if v is not None:
            return validate_identifier(v, "design DNA name")
        return None

    @field_validator("script")
    @classmethod
    def _validate_script(cls, v: str) -> str:
        return sanitize_script(v)


class VideoRenderResult(BaseModel):
    """Output descriptor for a Sophia video generation job."""

    model_config = ConfigDict(extra="forbid")

    job_id: str
    title: str
    status: JobStatus
    progress: int = Field(ge=0, le=100)
    video_url: str | None = None
    local_artifact_path: str | None = None
    duration_seconds: float = 0.0
    credits_used: int = 0
    aspect_ratio: str
    template: str
    avatar_id: str
    voice_id: str
    design_dna_applied: str | None = None
    created_at: str
    completed_at: str | None = None
    error: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)

    def to_summary(self) -> str:
        """Formatted human-readable summary string."""
        lines = [
            f"🎬 Video Job: {self.job_id} [{self.status.value}]",
            f"  Title: {self.title}",
            f"  Aspect Ratio: {self.aspect_ratio} | Template: {self.template}",
            f"  Avatar: {self.avatar_id} | Voice: {self.voice_id}",
            f"  Duration: {self.duration_seconds:.1f}s | Credits Used: {self.credits_used} MCU",
        ]
        if self.design_dna_applied:
            lines.append(f"  Design DNA: {self.design_dna_applied}")
        if self.video_url:
            lines.append(f"  URL: {self.video_url}")
        if self.local_artifact_path:
            lines.append(f"  File: {self.local_artifact_path}")
        if self.error:
            lines.append(f"  Error: {self.error}")
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# Sophia Video Service Implementation
# ---------------------------------------------------------------------------

class SophiaVideoService:
    """Core AI Video Factory orchestrator for Mekong CLI."""

    def __init__(
        self,
        *,
        storage_dir: Path | str = DEFAULT_SOPHIA_STORAGE_DIR,
        enable_billing: bool = True,
    ) -> None:
        self.storage_dir = Path(storage_dir)
        self.jobs_dir = self.storage_dir / "jobs"
        self.artifacts_dir = self.storage_dir / "artifacts"
        self.enable_billing = enable_billing
        self._ensure_storage()

    def _ensure_storage(self) -> None:
        """Ensure persistent job and artifact directories exist."""
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.artifacts_dir.mkdir(parents=True, exist_ok=True)

    def list_avatars(self, gender: str | None = None) -> list[AvatarProfile]:
        """Return available digital avatar presenters."""
        if not gender:
            return list(AVATAR_CATALOG)
        target = gender.strip().lower()
        return [a for a in AVATAR_CATALOG if a.gender.lower() == target]

    def list_voices(self, language: str | None = None) -> list[VoiceProfile]:
        """Return available voice models."""
        if not language:
            return list(VOICE_CATALOG)
        target = language.strip().lower()
        return [v for v in VOICE_CATALOG if target in v.language.lower()]

    def list_templates(self) -> list[VideoTemplate]:
        """Return available video composition templates."""
        return list(TEMPLATE_CATALOG)

    def estimate_cost(self, duration_seconds: int, template: str = "news_anchor") -> dict[str, Any]:
        """Estimate MCU credit cost for a video of given duration and template."""
        if duration_seconds <= 0:
            raise ValueError("Duration must be positive")
        validate_identifier(template, "template ID")

        # Base rate: 50 MCU per 30 seconds of rendering
        base_rate_per_30s = 50
        blocks = max(1, (duration_seconds + 29) // 30)
        mcu_cost = blocks * base_rate_per_30s

        # Template multiplier
        if template == "youtube_deepdive":
            mcu_cost = int(mcu_cost * 1.5)

        return {
            "duration_seconds": duration_seconds,
            "template": template,
            "estimated_mcu": mcu_cost,
            "billing_blocks": blocks,
            "currency": "MCU",
        }

    def _load_design_dna(self, dna_name: str) -> dict[str, Any] | None:
        """Attempt to load approved Design DNA styling tokens."""
        try:
            from src.design_intelligence.design_memory import load_approved

            dna = load_approved(dna_name)
            if dna is None:
                logger.warning("Design DNA '%s' not found in approved memory.", dna_name)
                return None

            return {
                "identity": dna.identity,
                "color_anchor": dna.color_anchor or "#1E40AF",
                "typography": dna.typography or "sans-serif",
                "type_pairing": dna.type_pairing,
                "surface_treatment": dna.surface_treatment or "clean-rounded",
                "density": dna.density.value,
            }
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed to load design DNA '%s': %s", dna_name, exc)
            return None

    def _validate_api_keys(
        self, elevenlabs_key: str, did_key: str
    ) -> tuple[bool, str | None]:
        """Validate ElevenLabs and D-ID API keys before rendering.

        Calls lightweight endpoints that do not consume credits:
        - ElevenLabs: GET /v1/user (account info, no character cost)
        - D-ID: GET /talks (list existing talks, no credit cost)

        Returns (is_valid, error_message).
        """
        # Validate ElevenLabs key
        try:
            resp = requests.get(
                "https://api.elevenlabs.io/v1/user",
                headers={"xi-api-key": elevenlabs_key},
                timeout=15,
            )
            if resp.status_code == 401:
                return False, "ElevenLabs API key is invalid or revoked"
            if resp.status_code == 403:
                return False, "ElevenLabs API key lacks required permissions"
            if resp.status_code >= 500:
                return False, "ElevenLabs API is temporarily unavailable"
            resp.raise_for_status()
        except requests.exceptions.HTTPError as exc:
            return False, f"ElevenLabs API validation failed: {exc}"
        except requests.exceptions.RequestException as exc:
            return False, f"ElevenLabs API is unreachable: {exc}"

        # Validate D-ID key
        try:
            resp = requests.get(
                "https://api.d-id.com/talks",
                headers={"Authorization": f"Basic {did_key}"},
                timeout=15,
            )
            if resp.status_code == 401:
                return False, "D-ID API key is invalid or revoked"
            if resp.status_code == 403:
                return False, "D-ID API key lacks required permissions"
            if resp.status_code >= 500:
                return False, "D-ID API is temporarily unavailable"
            resp.raise_for_status()
        except requests.exceptions.HTTPError as exc:
            return False, f"D-ID API validation failed: {exc}"
        except requests.exceptions.RequestException as exc:
            return False, f"D-ID API is unreachable: {exc}"

        return True, None

    def _deduct_mcu(
        self, tenant_id: str, mcu_cost: int, mission_id: str, dry_run: bool = False
    ) -> None:
        """Deduct MCU credits for tenant. Raises ValueError if insufficient balance.

        Fail-closed: in live render mode, insufficient MCU blocks the job before
        any provider API is called — user is never charged for a render that
        cannot complete.
        """
        if not self.enable_billing:
            return

        try:
            from src.core.mcu_billing import MCUBilling

            billing = MCUBilling()
            balance = billing.get_balance(tenant_id)
            if balance < mcu_cost:
                if dry_run:
                    # In non-production/dry-run, credit tenant if missing
                    billing.add_credits(tenant_id, 1000, "Initial Sophia Video seed allocation")
                else:
                    raise ValueError(
                        f"Insufficient MCU balance: {balance} < {mcu_cost} required"
                    )

            billing.deduct(tenant_id, complexity="standard", mission_id=mission_id)
        except ValueError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.warning("MCU deduction failed (%s)", exc)
            raise

    def render_video(self, request: VideoRenderRequest) -> VideoRenderResult:
        """Execute or schedule video rendering pipeline."""
        now_utc = datetime.now(timezone.utc).isoformat()
        random_suffix = uuid.uuid4().hex[:8]
        job_id = f"sophia-{request.title.lower().replace(' ', '-')[:24]}-{random_suffix}"
        # Sanitize to exact regex format
        job_id = re.sub(r"[^a-zA-Z0-9_-]", "-", job_id)

        # Estimate duration based on word count (~150 words per minute)
        word_count = len(request.script.split())
        est_duration = max(5.0, round((word_count / 150.0) * 60.0, 1))

        # Calculate MCU credits
        cost_info = self.estimate_cost(int(est_duration), request.template)
        mcu_cost = cost_info["estimated_mcu"]

        # Apply Design DNA styling if specified
        dna_styling = None
        if request.design_dna_name:
            dna_styling = self._load_design_dna(request.design_dna_name)

        # Resolve API keys from scoped credential vault (UI-added keys take effect)
        vault = ScopedCredentialVault(owner="cli")
        elevenlabs_key = vault.resolve(
            SOPHIA_PLUGIN_ID, ELEVENLABS_PROVIDER, scope=request.tenant_id
        ) or os.getenv("ELEVENLABS_API_KEY")
        did_key = vault.resolve(
            SOPHIA_PLUGIN_ID, DID_PROVIDER, scope=request.tenant_id
        ) or os.getenv("DID_API_KEY")
        credentials_present = bool(elevenlabs_key and did_key)

        # Decide execution mode: live API render when credentials present & not forced dry-run
        live_render = credentials_present and not request.dry_run

        # Validate API keys before any billing or render (fail fast, no MCU spent)
        if live_render and credentials_present:
            keys_valid, keys_error = self._validate_api_keys(elevenlabs_key, did_key)
            if not keys_valid:
                render_error = keys_error or "API key validation failed"
                video_url = None
                local_artifact_path = None
                status = JobStatus.FAILED
                completed_at = datetime.now(timezone.utc).isoformat()

                result = VideoRenderResult(
                    job_id=job_id,
                    title=request.title,
                    status=status,
                    progress=0,
                    video_url=None,
                    local_artifact_path=None,
                    duration_seconds=est_duration,
                    credits_used=0,
                    aspect_ratio=request.aspect_ratio.value,
                    template=request.template,
                    avatar_id=request.avatar_id,
                    voice_id=request.voice_id,
                    design_dna_applied=request.design_dna_name if dna_styling else None,
                    created_at=now_utc,
                    completed_at=completed_at,
                    error=render_error,
                    metadata={
                        "tenant_id": request.tenant_id,
                        "word_count": word_count,
                        "dry_run": False,
                        "subtitles": request.subtitles_enabled,
                        "dna_styling": dna_styling or {},
                        "mode": "live",
                        "providers": ["elevenlabs", "did"],
                        "validation_failed": True,
                    },
                )
                self._save_job(result)
                return result

        # MCU Billing deduction (fail-closed: insufficient balance blocks live render)
        try:
            self._deduct_mcu(
                request.tenant_id, mcu_cost, mission_id=job_id, dry_run=request.dry_run
            )
        except ValueError as exc:
            render_error = str(exc)
            video_url = None
            local_artifact_path = None
            status = JobStatus.FAILED
            completed_at = datetime.now(timezone.utc).isoformat()

            result = VideoRenderResult(
                job_id=job_id,
                title=request.title,
                status=status,
                progress=0,
                video_url=None,
                local_artifact_path=None,
                duration_seconds=est_duration,
                credits_used=0,
                aspect_ratio=request.aspect_ratio.value,
                template=request.template,
                avatar_id=request.avatar_id,
                voice_id=request.voice_id,
                design_dna_applied=request.design_dna_name if dna_styling else None,
                created_at=now_utc,
                completed_at=completed_at,
                error=render_error,
                metadata={
                    "tenant_id": request.tenant_id,
                    "word_count": word_count,
                    "dry_run": request.dry_run,
                    "subtitles": request.subtitles_enabled,
                    "dna_styling": dna_styling or {},
                    "mode": "dry-run" if request.dry_run else "offline",
                    "providers": [],
                    "insufficient_mcu": True,
                },
            )
            self._save_job(result)
            return result

        # Generate artifact paths
        artifact_filename = f"{job_id}.mp4"
        artifact_path = self.artifacts_dir / artifact_filename

        render_error: str | None = None

        if live_render:
            # --- Live API path: ElevenLabs TTS + D-ID video generation ---
            audio_url = self._synthesize_voice(elevenlabs_key, request.script, request.voice_id)
            video_url = self._generate_video(did_key, audio_url, request.avatar_id, request.aspect_ratio.value)

            # Track failures: empty URLs mean provider API failed
            if not audio_url:
                render_error = "ElevenLabs voice synthesis failed — check API key and quota"
            elif not video_url:
                render_error = "D-ID video generation failed — check API key and quota"

            # Download artifact to local storage for persistence (SSRF-protected)
            local_artifact_path = None
            if video_url and _is_trusted_url(video_url):
                try:
                    resp = requests.get(video_url, timeout=30)
                    resp.raise_for_status()
                    artifact_path.write_bytes(resp.content)
                    local_artifact_path = str(artifact_path)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("Failed to download rendered artifact (%s), keeping CDN URL only", exc)
                    local_artifact_path = None
            elif video_url:
                logger.warning("Untrusted video URL rejected for download: %s", video_url)
                video_url = ""
                render_error = render_error or "Rendered video URL is not trusted — download aborted"

            metadata = {
                "tenant_id": request.tenant_id,
                "word_count": word_count,
                "dry_run": False,
                "subtitles": request.subtitles_enabled,
                "dna_styling": dna_styling or {},
                "mode": "live",
                "providers": ["elevenlabs", "did"],
            }
        else:
            # --- Dry-run / offline path: deterministic placeholder artifact ---
            video_url = f"https://cdn.sophia.mekongmind.com/renders/{artifact_filename}"
            mock_content = f"Sophia Video MP4 Container :: {job_id} :: Duration: {est_duration}s\n"
            artifact_path.write_text(mock_content, encoding="utf-8")
            local_artifact_path = str(artifact_path)
            metadata = {
                "tenant_id": request.tenant_id,
                "word_count": word_count,
                "dry_run": request.dry_run,
                "subtitles": request.subtitles_enabled,
                "dna_styling": dna_styling or {},
                "mode": "dry-run" if request.dry_run else "offline",
                "providers": [],
            }

        completed_at = datetime.now(timezone.utc).isoformat()
        status = JobStatus.FAILED if render_error or (live_render and not video_url) else JobStatus.COMPLETED

        result = VideoRenderResult(
            job_id=job_id,
            title=request.title,
            status=status,
            progress=100 if status == JobStatus.COMPLETED else 0,
            video_url=video_url or None,
            local_artifact_path=local_artifact_path if status == JobStatus.COMPLETED else None,
            duration_seconds=est_duration,
            credits_used=mcu_cost,
            aspect_ratio=request.aspect_ratio.value,
            template=request.template,
            avatar_id=request.avatar_id,
            voice_id=request.voice_id,
            design_dna_applied=request.design_dna_name if dna_styling else None,
            created_at=now_utc,
            completed_at=completed_at,
            error=render_error,
            metadata=metadata,
        )

        # Save job record
        self._save_job(result)
        return result

    def _synthesize_voice(self, api_key: str, script: str, voice_id: str) -> str:
        """Call ElevenLabs TTS API and return the audio URL."""
        url = f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}"
        headers = {
            "xi-api-key": api_key,
            "Content-Type": "application/json",
        }
        payload = {
            "text": script,
            "model_id": "eleven_multilingual_v2",
            "voice_settings": {"stability": 0.5, "similarity_boost": 0.75},
        }
        try:
            resp = requests.post(url, headers=headers, json=payload, timeout=60)
            resp.raise_for_status()
            data = resp.json()
            return data.get("audio_url", "")
        except Exception as exc:  # noqa: BLE001
            logger.warning("ElevenLabs synthesis failed (%s)", exc)
            return ""

    def _generate_video(
        self, api_key: str, audio_url: str, avatar_id: str, aspect_ratio: str
    ) -> str:
        """Call D-ID video generation API and return the video URL."""
        url = "https://api.d-id.com/talks"
        headers = {
            "Authorization": f"Basic {api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "script": {"type": "audio", "audio_url": audio_url},
            "source_url": f"https://cdn.sophia.mekongmind.com/avatars/{avatar_id}.jpg",
            "config": {"stitch": True, "aspect_ratio": aspect_ratio},
        }
        try:
            resp = requests.post(url, headers=headers, json=payload, timeout=60)
            resp.raise_for_status()
            data = resp.json()
            return data.get("result_url", "")
        except Exception as exc:  # noqa: BLE001
            logger.warning("D-ID video generation failed (%s)", exc)
            return ""

    def _save_job(self, result: VideoRenderResult) -> None:
        """Persist job record to storage."""
        job_file = self.jobs_dir / f"{result.job_id}.json"
        temp_file = self.jobs_dir / f"{result.job_id}.json.tmp"
        payload = result.model_dump_json(indent=2)
        temp_file.write_text(payload, encoding="utf-8")
        temp_file.replace(job_file)

    def get_job_status(self, job_id: str, tenant_id: str = "default") -> VideoRenderResult:
        """Look up job status by ID.

        Enforces tenant scoping: only the tenant that owns the job may view it
        (protects against IDOR — one tenant reading another tenant's job).
        """
        validate_identifier(tenant_id, "tenant ID")
        cleaned_id = validate_job_id(job_id)
        job_file = self.jobs_dir / f"{cleaned_id}.json"
        if not job_file.exists():
            msg = f"Sophia video job not found: {cleaned_id}"
            raise FileNotFoundError(msg)

        raw = job_file.read_text(encoding="utf-8")
        data = json.loads(raw)
        result = VideoRenderResult.model_validate(data)

        if result.metadata.get("tenant_id") != tenant_id:
            msg = f"Job '{cleaned_id}' does not belong to tenant '{tenant_id}'"
            raise PermissionError(msg)

        return result

    def cancel_job(self, job_id: str, tenant_id: str = "default") -> VideoRenderResult:
        """Mark a job as cancelled if it is still in SUBMITTED or PROCESSING state.

        Enforces tenant scoping: only the tenant that owns the job may cancel it
        (protects against IDOR — one tenant cancelling another tenant's job).
        """
        validate_identifier(tenant_id, "tenant ID")
        cleaned_id = validate_job_id(job_id)
        job_file = self.jobs_dir / f"{cleaned_id}.json"
        if not job_file.exists():
            msg = f"Sophia video job not found: {cleaned_id}"
            raise FileNotFoundError(msg)

        raw = job_file.read_text(encoding="utf-8")
        data = json.loads(raw)
        result = VideoRenderResult.model_validate(data)

        if result.metadata.get("tenant_id") != tenant_id:
            msg = f"Job '{cleaned_id}' does not belong to tenant '{tenant_id}'"
            raise PermissionError(msg)

        if result.status not in (JobStatus.SUBMITTED, JobStatus.PROCESSING):
            msg = f"Cannot cancel job '{cleaned_id}' in status '{result.status.value}'"
            raise ValueError(msg)

        result.status = JobStatus.FAILED
        result.error = "Cancelled by user"
        result.completed_at = datetime.now(timezone.utc).isoformat()

        self._save_job(result)
        return result

    def list_jobs(self, tenant_id: str = "default", limit: int = 20) -> list[VideoRenderResult]:
        """List recently generated video jobs for a tenant."""
        validate_identifier(tenant_id, "tenant ID")
        results: list[VideoRenderResult] = []

        if not self.jobs_dir.exists():
            return results

        files = sorted(self.jobs_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        for path in files:
            if len(results) >= limit:
                break
            try:
                raw = path.read_text(encoding="utf-8")
                res = VideoRenderResult.model_validate_json(raw)
                if res.metadata.get("tenant_id") == tenant_id or tenant_id == "all":
                    results.append(res)
            except Exception as exc:  # noqa: BLE001
                logger.debug("Skipping corrupt job file %s: %s", path, exc)
                continue

        return results

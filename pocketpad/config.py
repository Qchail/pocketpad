"""Configuration + persisted state for pocketpad."""

from __future__ import annotations

import json
import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path

APP_NAME = "pocketpad"
STATE_DIR = Path(
    os.environ.get("POCKETPAD_STATE_DIR") or (Path.home() / ".config" / APP_NAME)
).expanduser()


@dataclass
class Config:
    https_port: int = 47800
    http_port: int = 47801
    bind_host: str = "0.0.0.0"
    https_enabled: bool = True
    http_enabled: bool = True
    regenerate_cert: bool = False
    state_dir: Path = field(default_factory=lambda: STATE_DIR)
    token: str = ""

    @classmethod
    def load(cls, state_dir: Path | None = None) -> "Config":
        state_dir = state_dir or STATE_DIR
        state_dir.mkdir(parents=True, exist_ok=True)
        state_file = state_dir / "state.json"
        data: dict = {}
        if state_file.exists():
            try:
                data = json.loads(state_file.read_text())
            except Exception:
                data = {}
        token = data.get("token") or secrets.token_urlsafe(12)
        data["token"] = token
        state_file.write_text(json.dumps(data, indent=2))
        return cls(token=token, state_dir=state_dir)

    def regenerate_token(self) -> None:
        self.token = secrets.token_urlsafe(12)
        state_file = self.state_dir / "state.json"
        data: dict = {}
        if state_file.exists():
            try:
                data = json.loads(state_file.read_text())
            except Exception:
                data = {}
        data["token"] = self.token
        state_file.write_text(json.dumps(data, indent=2))

    @property
    def cert_file(self) -> Path:
        return self.state_dir / "cert.pem"

    @property
    def key_file(self) -> Path:
        return self.state_dir / "key.pem"

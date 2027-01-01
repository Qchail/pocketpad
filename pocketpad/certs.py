"""TLS certificate provisioning for local HTTPS.

Mobile browsers only expose secure-context APIs (e.g. Screen Wake Lock,
DeviceMotionEvent, getUserMedia) over HTTPS, so the phone page must be served
over HTTPS with a certificate it trusts.

Order of preference:
1. Reuse existing cert/key in the state dir when still valid for current IPs.
2. mkcert (if installed): issues a cert from a local CA that can be trusted
   once on the phone (iOS profile or Android CA import).
3. openssl self-signed cert: works, but the phone browser shows a warning.
"""

from __future__ import annotations

import json
import shutil
import socket
import subprocess
from pathlib import Path

from .config import Config


def _is_ip(name: str) -> bool:
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.inet_pton(family, name)
            return True
        except OSError:
            continue
    return False


def local_ipv4_addresses() -> list[str]:
    ips: set[str] = set()
    for ifname in ("en0", "en1", "en2", "en3"):
        try:
            out = subprocess.run(
                ["ipconfig", "getifaddr", ifname],
                capture_output=True,
                text=True,
                timeout=2,
            )
            ip = out.stdout.strip()
            if ip:
                ips.add(ip)
        except Exception:
            pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("192.0.2.1", 80))  # TEST-NET; UDP connect sends no packets
        ip = s.getsockname()[0]
        s.close()
        if ip and not ip.startswith("127."):
            ips.add(ip)
    except OSError:
        pass
    return sorted(ips)


def _names() -> list[str]:
    host = socket.gethostname()
    names = ["localhost", "127.0.0.1", "::1", host]
    if not host.endswith(".local"):
        names.append(f"{host}.local")
    names += local_ipv4_addresses()
    seen: set[str] = set()
    out: list[str] = []
    for n in names:
        if n and n not in seen:
            seen.add(n)
            out.append(n)
    return out


def ensure_cert(config: Config, force: bool = False) -> dict:
    """Return {"cert": Path, "key": Path, "mode": "mkcert"|"selfsigned", "ca": str|None}."""
    meta_file = config.state_dir / "cert-meta.json"
    names = _names()
    if (
        not force
        and config.cert_file.exists()
        and config.key_file.exists()
        and meta_file.exists()
    ):
        try:
            meta = json.loads(meta_file.read_text())
            cached_mode = meta.get("mode", "selfsigned")
            if set(meta.get("names", [])) >= set(names) and (
                cached_mode == "mkcert" or not shutil.which("mkcert")
            ):
                return {
                    "cert": config.cert_file,
                    "key": config.key_file,
                    "mode": cached_mode,
                    "ca": meta.get("ca"),
                }
        except Exception:
            pass

    mode = "selfsigned"
    ca: str | None = None
    mkcert = shutil.which("mkcert")
    if mkcert:
        try:
            subprocess.run(
                [mkcert, "-cert-file", str(config.cert_file), "-key-file", str(config.key_file), *names],
                check=True,
                capture_output=True,
                text=True,
                timeout=60,
            )
            mode = "mkcert"
            ca_out = subprocess.run(
                [mkcert, "-CAROOT"], capture_output=True, text=True, timeout=10
            ).stdout.strip()
            if ca_out:
                candidate = Path(ca_out) / "rootCA.pem"
                if candidate.exists():
                    ca = str(candidate)
        except Exception:
            mode = "selfsigned"

    if mode == "selfsigned":
        san = ",".join(
            (f"IP:{n}" if _is_ip(n) else f"DNS:{n}") for n in names
        )
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-sha256",
                "-nodes",
                "-days",
                "3650",
                "-keyout",
                str(config.key_file),
                "-out",
                str(config.cert_file),
                "-subj",
                "/CN=pocketpad Local",
                "-addext",
                f"subjectAltName={san}",
            ],
            check=True,
            capture_output=True,
            text=True,
            timeout=60,
        )

    meta_file.write_text(json.dumps({"names": names, "mode": mode, "ca": ca}, indent=2))
    return {"cert": config.cert_file, "key": config.key_file, "mode": mode, "ca": ca}

"""CLI entry: python -m pocketdeck"""

from __future__ import annotations

import argparse
import asyncio
import logging
import sys

from . import __version__
from .config import Config


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        prog="pocketdeck",
        description="iPhone → Mac 遥控器：体感空鼠 + 触控板 + 语音听写",
    )
    p.add_argument("--https-port", type=int, default=47800, help="HTTPS 端口（默认 47800）")
    p.add_argument("--http-port", type=int, default=47801, help="HTTP 端口（默认 47801）")
    p.add_argument("--bind", default="0.0.0.0", help="监听地址（默认 0.0.0.0；仅本机用 127.0.0.1）")
    p.add_argument("--no-https", action="store_true", help="不启用 HTTPS（体感/语音需要 HTTPS）")
    p.add_argument("--no-http", action="store_true", help="不启用 HTTP 端口")
    p.add_argument("--new-token", action="store_true", help="重新生成配对令牌，旧链接失效")
    p.add_argument("--regenerate-cert", action="store_true", help="强制重新生成 TLS 证书")
    p.add_argument("--check", action="store_true", help="只检查环境（权限、证书、IP），不启动服务")
    p.add_argument("-v", "--verbose", action="store_true", help="输出详细日志")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    config = Config.load()
    config.https_port = args.https_port
    config.http_port = args.http_port
    config.bind_host = args.bind
    config.https_enabled = not args.no_https
    config.http_enabled = not args.no_http
    config.regenerate_cert = args.regenerate_cert
    if args.new_token:
        config.regenerate_token()

    if args.check:
        from .certs import ensure_cert, local_ipv4_addresses
        from .input_control import accessibility_trusted

        info = ensure_cert(config, force=args.regenerate_cert)
        print(f"PocketDeck {__version__}")
        print("辅助功能权限:", "已授予 ✓" if accessibility_trusted() else "未授予（需要在系统设置里手动勾选）")
        print("局域网 IP:", ", ".join(local_ipv4_addresses()) or "(未发现)")
        print("证书模式:", info["mode"], "→", info["cert"])
        if info.get("mode") == "mkcert":
            print("mkcert 根证书:", info.get("ca"))
        print("配对令牌:", config.token)
        return 0

    from .server import run

    try:
        asyncio.run(run(config))
    except KeyboardInterrupt:
        print("\n已停止。")
    return 0


if __name__ == "__main__":
    sys.exit(main())

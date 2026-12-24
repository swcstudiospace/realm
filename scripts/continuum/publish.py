#!/usr/bin/env python3
"""JetStream publisher for send.mjs.

Usage: publish.py <subject> <json-file> <msg-id>

Connects to CONTINUUM_NATS_URL (default nats://127.0.0.1:4422). The token is read at run time from the file named by
CONTINUUM_NATS_TOKEN_FILE, else from the authorization block of CONTINUUM_NATS_CONF; it is never printed. A host other
than 127.0.0.1, localhost or ::1 is refused unless the URL is tls:// or wss://. The message id lets JetStream drop a
retried publish within its duplicate window.
"""
import asyncio
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

NATS_URL = os.environ.get("CONTINUUM_NATS_URL", "nats://127.0.0.1:4422")
CONF = Path(os.environ.get("CONTINUUM_NATS_CONF", "/etc/omega-plane-nats/nats-server.conf"))
# Only these are reached without TLS: the token must not cross a network in the clear.
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def check_transport(url: str) -> None:
    parsed = urlsplit(url if "://" in url else f"nats://{url}")
    if parsed.hostname not in LOOPBACK_HOSTS and parsed.scheme not in ("tls", "wss"):
        raise RuntimeError("a NATS host other than 127.0.0.1, localhost or ::1 needs a tls:// or wss:// URL")


def extract_token() -> str:
    token_file = os.environ.get("CONTINUUM_NATS_TOKEN_FILE")
    if token_file:
        return Path(token_file).read_text().strip()
    # Only the authorization block is searched: another block's token is not this server's client credential.
    match = re.search(
        r'authorization\s*[:=]?\s*\{[^{}]*?token\s*[:=]\s*(?:"([^"]+)"|([^\s,;{}#"]+))', CONF.read_text()
    )
    if not match:
        raise RuntimeError("no token found in the NATS authorization block")
    return match.group(1) or match.group(2)


async def main() -> None:
    subject, path, msg_id = sys.argv[1], sys.argv[2], sys.argv[3]
    check_transport(NATS_URL)
    import nats

    nc = await nats.connect(NATS_URL, token=extract_token(), max_reconnect_attempts=2, connect_timeout=10)
    try:
        ack = await nc.jetstream().publish(subject, Path(path).read_bytes(), headers={"Nats-Msg-Id": msg_id})
        print(f"published {subject} seq={ack.seq} stream={ack.stream}")
    finally:
        await nc.close()


if __name__ == "__main__":
    asyncio.run(main())

#!/usr/bin/env python3
"""JetStream publisher for send.mjs.

Usage: publish.py <subject> <json-file> <msg-id>

Connects to CONTINUUM_NATS_URL (default nats://127.0.0.1:4422). The token is read at run time from the file named by
CONTINUUM_NATS_TOKEN_FILE, else from the authorization block of CONTINUUM_NATS_CONF; it is never printed. The message
id lets JetStream drop a retried publish within its duplicate window.
"""
import asyncio
import os
import re
import sys
from pathlib import Path

NATS_URL = os.environ.get("CONTINUUM_NATS_URL", "nats://127.0.0.1:4422")
CONF = Path(os.environ.get("CONTINUUM_NATS_CONF", "/etc/omega-plane-nats/nats-server.conf"))


def _strip_comment_lines(text: str) -> str:
    # Remove whole-line and trailing '#'/ '//' comments, respecting double-quoted strings (with backslash
    # escapes) so a '#' inside a quoted token is kept and a commented-out token after code cannot match.
    out = []
    for line in text.splitlines():
        cut = len(line)
        in_string = False
        i = 0
        while i < len(line):
            ch = line[i]
            if in_string:
                if ch == "\\":
                    i += 1
                elif ch == '"':
                    in_string = False
            elif ch == '"':
                in_string = True
            elif ch == "#" or (ch == "/" and line[i + 1 : i + 2] == "/"):
                cut = i
                break
            i += 1
        out.append(line[:cut])
    return "\n".join(out)


def _authorization_scope(text: str) -> str:
    match = re.search(r"(?m)^\s*authorization\s*\{", text)
    if not match:
        raise RuntimeError("no authorization block found in NATS config")
    start = match.end()
    depth, in_string = 1, False
    i = start
    while i < len(text):
        ch = text[i]
        if in_string:
            if ch == "\\":
                i += 1  # skip the escaped character too, so \" cannot terminate the string early
            elif ch == '"':
                in_string = False
        elif ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start:i]
        i += 1
    raise RuntimeError("unterminated authorization block in NATS config")


def extract_token() -> str:
    token_file = os.environ.get("CONTINUUM_NATS_TOKEN_FILE")
    if token_file:
        return Path(token_file).read_text().strip()
    scope = _strip_comment_lines(_authorization_scope(_strip_comment_lines(CONF.read_text())))
    match = re.search(r'(?m)^\s*token\s*:\s*"([^"]+)"', scope) or re.search(r"(?m)^\s*token\s*:\s*([^\s#]+)", scope)
    if not match:
        raise RuntimeError("no token found in the NATS authorization block")
    return match.group(1)


async def main() -> None:
    subject, path, msg_id = sys.argv[1], sys.argv[2], sys.argv[3]
    import nats

    nc = await nats.connect(NATS_URL, token=extract_token(), max_reconnect_attempts=2, connect_timeout=10)
    try:
        ack = await nc.jetstream().publish(subject, Path(path).read_bytes(), headers={"Nats-Msg-Id": msg_id})
        print(f"published {subject} seq={ack.seq} stream={ack.stream}")
    finally:
        await nc.close()


if __name__ == "__main__":
    asyncio.run(main())

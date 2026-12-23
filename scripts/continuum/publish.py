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
            elif ch in "#/" and (i == 0 or line[i - 1] in " \t{};,"):
                # Only a comment at a token boundary: '//' or '#' glued to a preceding
                # non-space character is part of an unquoted token value, not a comment.
                if ch == "#" or line[i + 1 : i + 2] == "/":
                    cut = i
                    break
            i += 1
        out.append(line[:cut])
    return "\n".join(out)


def _authorization_scope(text: str) -> str:
    # String-aware entry search: a quoted value containing "\nauthorization {" must not win over the real block.
    start = None
    in_string, i = False, 0
    while i < len(text):
        ch = text[i]
        if in_string:
            if ch == "\\":
                i += 1
            elif ch == '"':
                in_string = False
        elif ch == '"':
            in_string = True
        elif i == 0 or text[i - 1] == "\n":
            match = re.match(r"\s*authorization\s*\{", text[i:])
            if match:
                start = i + match.end()
                break
        i += 1
    if start is None:
        raise RuntimeError("no authorization block found in NATS config")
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


_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "v": "\v", "a": "\a", "\\": "\\", '"': '"', "'": "'", "/": "/"}


def _unescape_quoted(value: str) -> str:
    # NATS quoted strings use Go-like escapes: \n/\t/... are control characters, \xHH is a byte;
    # any other escaped char stands for itself (so \\ and \" work, and \d is just 'd').
    def repl(match):
        esc = match.group(1)
        if esc in _ESCAPES:
            return _ESCAPES[esc]
        if esc.startswith("x"):
            try:
                return chr(int(esc[1:], 16))
            except ValueError:
                return esc
        return esc

    return re.sub(r"\\(x[0-9a-fA-F]{2}|.)", repl, value, flags=re.S)


def _top_level_token(scope: str):
    # Only a `token:` at the authorization block's own depth counts; tokens inside nested
    # users/permissions blocks (or inside quoted strings) must not win over it.
    depth, in_string, i = 0, False, 0
    while i < len(scope):
        ch = scope[i]
        if in_string:
            if ch == "\\":
                i += 1
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif depth == 0 and (i == 0 or scope[i - 1] in " \t\r\n{;,}"):
            # Boundary anchor: 'token' glued to a preceding word char (e.g. 'mytoken:') is a
            # longer key/value word, not the authorization token.
            match = re.match(r"token\s*:\s*", scope[i:])
            if match:
                rest = scope[i + match.end():]
                quoted = re.match(r'"((?:\\.|[^"\\])*)"', rest)
                if quoted:
                    return _unescape_quoted(quoted.group(1))
                unquoted = re.match(r"([^\s};,]+)", rest)
                if unquoted:
                    return unquoted.group(1)
        i += 1
    return None


def extract_token() -> str:
    token_file = os.environ.get("CONTINUUM_NATS_TOKEN_FILE")
    if token_file:
        try:
            path = Path(token_file)
            # Strip only trailing editor whitespace/newlines, never leading spaces (may be part of the token).
            token = re.sub(r"(?:\r\n|\r|\n)+$", "", path.read_text()).rstrip(" \t")
            if path.stat().st_mode & 0o077:
                print(f"warning: CONTINUUM_NATS_TOKEN_FILE {token_file} is group/world-readable; chmod 600", file=sys.stderr)
        except OSError as error:
            raise RuntimeError(f"cannot read CONTINUUM_NATS_TOKEN_FILE {token_file}: {error.strerror or error}") from None
        if not token:
            raise RuntimeError(f"empty CONTINUUM_NATS_TOKEN_FILE {token_file}")
        return token
    try:
        text = CONF.read_text()
    except OSError as error:
        raise RuntimeError(f"cannot read NATS config {CONF}: {error.strerror or error}") from None
    scope = _authorization_scope(_strip_comment_lines(text))
    token = _top_level_token(scope)
    if not token:
        raise RuntimeError("no top-level token found in the NATS authorization block")
    return token


async def main() -> None:
    if len(sys.argv) != 4:
        print("usage: publish.py <subject> <json-file> <msg-id>", file=sys.stderr)
        raise SystemExit(2)
    subject, path, msg_id = sys.argv[1], sys.argv[2], sys.argv[3]
    try:
        payload = Path(path).read_bytes()
    except OSError as error:
        print(f"cannot read payload file {path}: {error.strerror or error}", file=sys.stderr)
        raise SystemExit(1) from None
    import nats

    nc = await nats.connect(NATS_URL, token=extract_token(), max_reconnect_attempts=2, connect_timeout=10)
    try:
        ack = await nc.jetstream().publish(subject, payload, headers={"Nats-Msg-Id": msg_id})
        print(f"published {subject} seq={ack.seq} stream={ack.stream}")
    finally:
        await nc.close()


if __name__ == "__main__":
    asyncio.run(main())

"""最小 LSP 桩：只为验证 Nova 的客户端协议路径，不依赖真实语言服务器。

实现三个请求：initialize、workspace/symbol、textDocument/references。
收到 notification 不回包（真实服务器也不回）。
"""
import json
import os
import sys


def read_message():
    headers = {}
    while True:
        raw = sys.stdin.buffer.readline()
        if not raw:
            return None
        if raw.strip() == b"":
            break
        key, _, val = raw.decode("latin-1").partition(":")
        headers[key.strip().lower()] = val.strip()
    try:
        size = int(headers.get("content-length", "0"))
    except ValueError:
        return None
    body = sys.stdin.buffer.read(size)
    if not body:
        return None
    return json.loads(body.decode("utf-8", "replace"))


def send_message(msg):
    raw = json.dumps(msg).encode("utf-8")
    sys.stdout.buffer.write(b"Content-Length: %d\r\n\r\n" % len(raw) + raw)
    sys.stdout.buffer.flush()


def reply(rid, result):
    send_message({"jsonrpc": "2.0", "id": rid, "result": result})


def location(line, col):
    return {
        "uri": "file://" + os.path.abspath("foo.py"),
        "range": {
            "start": {"line": line, "character": col},
            "end": {"line": line, "character": col + 3},
        },
    }


def main():
    while True:
        msg = read_message()
        if msg is None:
            return 0
        if "id" not in msg:
            continue
        rid = msg["id"]
        method = msg.get("method")
        if method == "initialize":
            reply(rid, {"capabilities": {"workspace": {"symbolProvider": True}}})
        elif method == "workspace/symbol":
            query = (msg.get("params") or {}).get("query", "")
            reply(rid, [] if not query else [
                {"name": query, "location": location(3, 2)},
            ])
        elif method == "textDocument/references":
            reply(rid, [location(3, 2), location(9, 6)])
        else:
            reply(rid, None)


if __name__ == "__main__":
    sys.exit(main())

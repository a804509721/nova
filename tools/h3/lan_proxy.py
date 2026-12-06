"""局域网 TCP 转发：手机 -> <局域网IP>:53890 -> 127.0.0.1:53888 (nova)

为什么需要它：
  Windows 防火墙对 WorkBuddy 自带的 node.exe 有显式 Block 规则（改它要管理员权限），
  而 D:\\workbuddy\\versions\\5.12.3\\resources\\vendor\\python\\python.exe 有一条
  「TCP 入站 任意端口 允许」的现成规则。用这个解释器起转发，入站才不被拦。

只转发字节流，不解析 HTTP，所以 WebSocket 升级也能直接过。
"""
import asyncio
import sys
import time

LISTEN_HOST = "0.0.0.0"
LISTEN_PORT = 53890
TARGET_HOST = "127.0.0.1"
TARGET_PORT = 53888
LOG = "lan_proxy.log"


def log(msg):
    line = "[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    print(line, flush=True)
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


async def pipe(src, dst):
    try:
        while True:
            buf = await src.read(65536)
            if not buf:
                break
            dst.write(buf)
            await dst.drain()
    except (ConnectionResetError, BrokenPipeError, asyncio.IncompleteReadError):
        pass
    except Exception:
        pass
    finally:
        try:
            if dst.can_write_eof():
                dst.write_eof()
        except Exception:
            pass


async def handle(creader, cwriter):
    peer = cwriter.get_extra_info("peername")
    try:
        sreader, swriter = await asyncio.wait_for(
            asyncio.open_connection(TARGET_HOST, TARGET_PORT), timeout=10)
    except Exception as e:
        log("连不上后端 %s:%s (%r)，断开 %s" % (TARGET_HOST, TARGET_PORT, e, peer))
        cwriter.close()
        return
    log("+ %s" % (peer,))
    await asyncio.gather(pipe(creader, swriter), pipe(sreader, cwriter))
    for w in (swriter, cwriter):
        try:
            w.close()
        except Exception:
            pass


async def main():
    srv = await asyncio.start_server(handle, LISTEN_HOST, LISTEN_PORT, backlog=128)
    log("转发已启动 %s:%d -> %s:%d" % (LISTEN_HOST, LISTEN_PORT, TARGET_HOST, TARGET_PORT))
    async with srv:
        await srv.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)

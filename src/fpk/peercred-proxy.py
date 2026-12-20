#!/usr/bin/env python3
"""SO_PEERCRED authentication proxy for the agent CLI socket.

Listens on a world-accessible Unix socket, reads the connecting process's
credentials with SO_PEERCRED, then forwards the connection to the bridge's
private internal socket.

With --inject-peer it prefixes the stream with a single {"type":"peer","uid":N}
line (plus the optional handshake secret) so the bridge can authorize the caller.

--reject-uid N refuses connections from uid N. Remote agent scripts run as the
application user, which is also the owner of these sockets; refusing that uid is
what keeps a remote script from reaching the gateway or from posing as a local
caller on the public socket.
"""
import json
import os
import signal
import socket
import struct
import sys
import threading
import time


def relay(src, dst):
    """Copy one direction, then half-close the destination so pending data flushes."""
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    try:
        dst.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def reject(conn, message):
    try:
        conn.sendall((json.dumps({"type": "fatal", "message": message}) + "\n").encode("utf-8"))
    except OSError:
        pass
    try:
        conn.close()
    except OSError:
        pass


HEADER_TIMEOUT_S = 10.0
try:
    HEADER_TIMEOUT_S = float(os.environ.get("FNAB_PROXY_HEADER_TIMEOUT", HEADER_TIMEOUT_S))
except (TypeError, ValueError):
    pass


def inject_http_header(conn, upstream, name, value):
    """Read the first HTTP request head and add one header line, then relay."""
    buf = b""
    # R7: never block forever on a client that connects and sends nothing
    # (or only part of a request head). Time out the header phase only; the
    # relay that follows stays blocking as before.
    try:
        deadline = time.monotonic() + HEADER_TIMEOUT_S
        try:
            while b"\r\n\r\n" not in buf and len(buf) < 65536:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise OSError("timed out reading HTTP request head")
                conn.settimeout(remaining)
                try:
                    chunk = conn.recv(65536)
                except socket.timeout:
                    # Slow/idle client: abort instead of holding the thread and
                    # the upstream connection forever.
                    raise OSError("timed out reading HTTP request head")
                except OSError:
                    chunk = b""
                if not chunk:
                    break
                buf += chunk
        finally:
            conn.settimeout(None)
        first = buf.find(b"\r\n")
        if first >= 0 and b"\r\n\r\n" in buf:
            head = buf[: first + 2] + ("%s: %s\r\n" % (name, value)).encode("utf-8") + buf[first + 2 :]
        else:
            head = buf
        upstream.sendall(head)
    except OSError:
        # Let handle() close both sockets; nothing has been relayed yet.
        try:
            conn.settimeout(None)
        except OSError:
            pass
        raise


def handle(conn, internal_path, options):
    uid = -1
    try:
        raw = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _pid, uid, _gid = struct.unpack("3i", raw)
    except OSError:
        pass
    if options["reject_uid"] is not None and uid == options["reject_uid"]:
        reject(conn, "this socket is not available to the application user")
        return
    upstream = None
    try:
        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        upstream.connect(internal_path)
        if options["inject_peer"]:
            peer = {"type": "peer", "uid": uid}
            if options["secret"]:
                peer["secret"] = options["secret"]
            upstream.sendall((json.dumps(peer) + "\n").encode("utf-8"))
        elif options["http_header"] and options["secret"]:
            inject_http_header(conn, upstream, options["http_header"], options["secret"])
    except OSError:
        # R7: upstream may already be connected (e.g. sendall raised EPIPE);
        # close it too so failed requests do not leak sockets.
        if upstream is not None:
            try:
                upstream.close()
            except OSError:
                pass
        reject(conn, "bridge unavailable")
        return
    up = threading.Thread(target=relay, args=(conn, upstream), daemon=True)
    up.start()
    relay(upstream, conn)
    up.join(timeout=5)
    for s in (conn, upstream):
        try:
            s.close()
        except OSError:
            pass


def parse_args(argv):
    options = {"inject_peer": True, "secret": None, "reject_uid": None, "mode": 0o666, "http_header": None}
    positional = []
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == "--inject-peer":
            options["inject_peer"] = True
        elif arg == "--no-inject-peer":
            options["inject_peer"] = False
        elif arg == "--reject-uid":
            index += 1
            if index >= len(argv):
                raise ValueError("--reject-uid needs a value")
            options["reject_uid"] = int(argv[index])
        elif arg == "--mode":
            index += 1
            if index >= len(argv):
                raise ValueError("--mode needs a value")
            options["mode"] = int(argv[index], 8)
        elif arg == "--http-header":
            index += 1
            if index >= len(argv):
                raise ValueError("--http-header needs a value")
            options["http_header"] = argv[index]
        else:
            positional.append(arg)
        index += 1
    if len(positional) != 2:
        raise ValueError("expected <public-socket> <internal-socket>")
    return positional[0], positional[1], options


def main():
    try:
        public_path, internal_path, options = parse_args(sys.argv[1:])
    except ValueError as error:
        sys.stderr.write("usage: peercred-proxy.py <public-socket> <internal-socket> "
                         "[--no-inject-peer] [--reject-uid N] [--mode OCTAL] [--http-header NAME]\n")
        sys.stderr.write("%s\n" % error)
        return 2
    # Optional handshake secret on the first stdin line (plain text or JSON).
    if not sys.stdin.isatty():
        try:
            line = sys.stdin.readline().strip()
            if line:
                if line.startswith("{"):
                    data = json.loads(line)
                    options["secret"] = data.get("secret")
                    if data.get("rejectUid") is not None:
                        options["reject_uid"] = int(data["rejectUid"])
                else:
                    options["secret"] = line
        except (OSError, ValueError):
            pass
    try:
        os.unlink(public_path)
    except FileNotFoundError:
        pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(public_path)
    os.chmod(public_path, options["mode"])
    server.listen(64)

    def stop(_signum, _frame):
        try:
            os.unlink(public_path)
        except OSError:
            pass
        os._exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    while True:
        try:
            conn, _ = server.accept()
        except OSError:
            break
        threading.Thread(target=handle, args=(conn, internal_path, options), daemon=True).start()
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""SO_PEERCRED authentication proxy for the agent CLI socket.

Listens on a world-accessible Unix socket, reads the connecting process's
credentials with SO_PEERCRED, then forwards the connection to the bridge's
private internal socket prefixed with a single {"type":"peer","uid":N} line.
The bridge checks the uid against its authorization table.
"""
import json
import os
import socket
import struct
import sys
import threading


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


SECRET = None


def handle(conn, internal_path):
    uid = -1
    try:
        raw = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _pid, uid, _gid = struct.unpack("3i", raw)
    except OSError:
        pass
    try:
        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        upstream.connect(internal_path)
        peer = {"type": "peer", "uid": uid}
        if SECRET:
            peer["secret"] = SECRET
        upstream.sendall((json.dumps(peer) + "\n").encode("utf-8"))
    except OSError:
        try:
            conn.sendall(b'{"type":"fatal","message":"bridge unavailable"}\n')
        except OSError:
            pass
        try:
            conn.close()
        except OSError:
            pass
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


def main():
    global SECRET
    if not sys.stdin.isatty():
        try:
            line = sys.stdin.readline().strip()
            if line:
                SECRET = line
        except OSError:
            pass
    if len(sys.argv) != 3:
        sys.stderr.write("usage: peercred-proxy.py <public-socket> <internal-socket>\n")
        return 2
    public_path, internal_path = sys.argv[1], sys.argv[2]
    try:
        os.unlink(public_path)
    except FileNotFoundError:
        pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(public_path)
    os.chmod(public_path, 0o666)
    server.listen(64)
    while True:
        try:
            conn, _ = server.accept()
        except OSError:
            break
        threading.Thread(target=handle, args=(conn, internal_path), daemon=True).start()
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Minimal static HTTP server on a Unix socket for the 0b probe app."""
import http.server
import os
import socketserver
import sys


class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True

    def get_request(self):
        request, _ = super().get_request()
        return request, ("unix", 0)


PREFIX = "/app/fnab-probe"


class Handler(http.server.SimpleHTTPRequestHandler):
    def address_string(self):
        return "unix"

    def translate_path(self, path):
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean == PREFIX:
            clean = "/"
        elif clean.startswith(PREFIX + "/"):
            clean = clean[len(PREFIX):]
        return super().translate_path(clean)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


def main():
    if len(sys.argv) != 3:
        sys.stderr.write("usage: probe_server.py <socket-path> <www-dir>\n")
        return 2
    sock_path, www_dir = sys.argv[1], sys.argv[2]
    os.chdir(www_dir)
    try:
        os.unlink(sock_path)
    except FileNotFoundError:
        pass
    with UnixHTTPServer(sock_path, Handler) as httpd:
        os.chmod(sock_path, 0o660)
        httpd.serve_forever()


if __name__ == "__main__":
    sys.exit(main())

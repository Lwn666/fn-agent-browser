"""Read both FPK layers without extracting any paths to disk."""
import gzip
import hashlib
import re
import sys
import tarfile

# Signing/secret material must never ship in the package, including backup
# forms (a.pem~, a.key-, "a.key ") and well-known secret filenames. Every
# path segment is checked, so a.key/secret.txt is rejected too.
# Keep in sync with isSigningMaterialName() in build-fpk.mjs.
SIGNING_EXT = re.compile(
    r"\.(key|pem|pfx|p12|crt|csr|der|p8|jks|keystore|cer|pkcs8|ppk|asc|gpg|pkcs12|p7b)(\.|$|[~\- ])",
    re.I,
)
SIGNING_NAMES = {
    "id_rsa", "id_ed25519", "id_ecdsa", "id_ecdsa_sk", "id_ed25519_sk", "id_xmss",
    "credentials", "credentials.json",
}
MAX_MANIFEST_BYTES = 1024 * 1024


def is_signing_material(segment):
    lower = segment.lower()
    stripped = lower.rstrip("~- ")
    if lower in SIGNING_NAMES or stripped in SIGNING_NAMES:
        return True
    if stripped == ".env" or lower.startswith(".env."):
        return True
    return bool(SIGNING_EXT.search(segment) or SIGNING_EXT.search(stripped))


def check(archive, required, outer=False):
    seen = set()
    values = {}
    for entry in archive:
        name = entry.name.removeprefix("./")
        if name == "." and entry.isdir():
            continue
        if (name in seen or "\\" in name or any(part in ("", ".", "..") for part in name.split("/"))
                or not (entry.isfile() or entry.isdir())):
            raise ValueError(f"unsafe or duplicate entry: {name!r}")
        seen.add(name)
        if outer and name.startswith("META-INF/"):
            if name not in ("META-INF/developer.crt", "META-INF/signature.json", "META-INF/checksums.json"):
                raise ValueError(f"unexpected metadata: {name}")
            continue
        if any(is_signing_material(part) for part in name.split("/")):
            raise ValueError(f"signing material: {name}")
        if name not in required:
            continue
        if not entry.isfile() or not entry.size:
            raise ValueError(f"invalid file: {name}")
        if name in ("cmd/main", "vendor/chromium/chrome", "bin/fn-agent-browser") and not entry.mode & 0o111:
            raise ValueError(f"not executable: {name}")
        stream = archive.extractfile(entry)
        if name == "app.tgz":
            with gzip.GzipFile(fileobj=stream) as raw, tarfile.open(fileobj=raw, mode="r|") as app:
                values[name] = check(app, {"version.txt", "www/index.html", "src/bridge/main.mjs",
                                           "vendor/ego-sdk/index.js", "vendor/chromium/chrome",
                                           "bin/fn-agent-browser"})["version.txt"]
                while raw.read(65536):  # include the gzip trailer in the integrity check
                    pass
        elif name in ("manifest", "version.txt"):
            # Read the whole manifest (bounded): a checksum line past the
            # old 64 KiB prefix must not be silently ignored.
            data = stream.read(MAX_MANIFEST_BYTES + 1)
            if len(data) > MAX_MANIFEST_BYTES:
                raise ValueError(f"oversized file: {name}")
            values[name] = data.decode().strip()
    if required - seen:
        raise ValueError(f"missing files: {required - seen}")
    return values


with tarfile.open(sys.argv[1], "r:gz") as package:
    files = check(package, {"manifest", "cmd/main", "ICON.PNG", "app.tgz"}, True)
    if re.findall(r"^appname\s*=\s*(\S+)", files["manifest"], re.M) != ["fn-agent-browser"]:
        raise ValueError("unexpected appname")
    version = re.findall(r"^version\s*=\s*(\S+)", files["manifest"], re.M)
    if version != [files["app.tgz"]] or not re.fullmatch(r"\d+\.\d+\.\d+", files["app.tgz"]):
        raise ValueError("manifest and app version mismatch")
    # fnpack writes this legacy transport checksum over the compressed app.tgz.
    # It detects accidental corruption only. It cannot authenticate the signer.
    checksums = re.findall(r"^checksum[ \t]*=[ \t]*(.*)$", files["manifest"], re.M)
    if checksums:
        digest = hashlib.md5(usedforsecurity=False)
        with package.extractfile(next(e for e in package if e.name.removeprefix("./") == "app.tgz")) as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        if checksums != [digest.hexdigest()]:
            raise ValueError("app.tgz checksum mismatch")

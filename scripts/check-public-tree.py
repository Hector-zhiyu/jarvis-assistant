"""Check the Git index before publishing. Findings contain paths and rule names only."""
from pathlib import PurePosixPath
import plistlib
import re
import subprocess
import sys


def git(*args):
    return subprocess.check_output(["git", *args])


forbidden_dirs = {
    "xcuserdata", "node_modules", "dist", "DerivedData", ".gitlab-cache",
    "artifacts", "__pycache__", ".venv", "pairing-records",
}
sensitive_extensions = {
    ".p8", ".p12", ".pem", ".key", ".cer", ".ipa", ".mobileprovision",
    ".provisionprofile", ".xcuserstate", ".xcarchive", ".sqlite", ".sqlite3", ".db",
    ".log", ".shortcut", ".aiff", ".wav", ".zip", ".dmg", ".tar", ".tgz",
}
rules = {
    "private key": rb"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----",
    "provider credential": rb"\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{23,}|gh[pousr]_[A-Za-z0-9]{28,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[0-9A-Z]{16})\b",
    "personal absolute home": rb"(?:/Users|/home)/[a-zA-Z0-9._-]+/",
    "personal device identifier": rb"\b0000[0-9A-Fa-f]{4}-[0-9A-Fa-f]{16}\b",
    "assigned Apple signing team": rb"\bDEVELOPMENT_TEAM\s*=\s*[A-Z0-9]{10}\s*;",
    "cloud resource ID": rb"\b(?:voice_[0-9a-f]{30,}|wxid_[a-zA-Z0-9]{8,})\b",
}
issues = []
entries = git("ls-files", "-s", "-z").split(b"\0")
for entry in filter(None, entries):
    header, raw_path = entry.split(b"\t", 1)
    mode, object_id, stage = header.split()
    path = PurePosixPath(raw_path.decode())
    name = path.name.lower()
    env = name.startswith(".env") or name.endswith(".env") or ".env." in name
    if mode not in (b"100644", b"100755") or stage != b"0":
        issues.append((path, "unexpected index entry"))
        continue
    if (forbidden_dirs.intersection(path.parts) or path.suffix.lower() in sensitive_extensions
            or name.endswith((".sqlite-wal", ".sqlite-shm")) or (env and not name.endswith(".example"))
            or name in (".ds_store", "local.xcconfig", "jarvis-settings.json")):
        issues.append((path, "private or generated file"))
        continue
    data = git("cat-file", "blob", object_id.decode())
    if path.suffix.lower() == ".png" and data.startswith(b"\x89PNG\r\n\x1a\n"):
        offset = 8
        while offset + 12 <= len(data):
            size = int.from_bytes(data[offset:offset + 4], "big")
            kind = data[offset + 4:offset + 8]
            if kind in (b"eXIf", b"tEXt", b"iTXt", b"zTXt"):
                issues.append((path, "PNG text or camera metadata"))
            offset += size + 12
        continue
    if data.startswith(b"bplist"):
        data = plistlib.dumps(plistlib.loads(data))
    if b"\0" in data:
        issues.append((path, "unexpected binary"))
        continue
    for label, pattern in rules.items():
        if re.search(pattern, data):
            issues.append((path, label))
for path, reason in issues:
    print(f"{path}: {reason}", file=sys.stderr)
if not any(entries):
    sys.exit("No staged or tracked files to check.")
if issues:
    sys.exit(1)
print("Public tree checks passed.")

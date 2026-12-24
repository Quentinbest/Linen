"""WF6–7, WF18–20. Local observations and private, immutable handoffs."""

import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
from pathlib import Path


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", *args])


def candidate():
    """Include actual bytes even for a second edit with identical porcelain status."""
    index = git("ls-files", "--stage", "-z")
    paths = git("ls-files", "--cached", "--others", "--exclude-standard", "-z")
    source = hashlib.sha256()
    for raw in sorted(set(paths.split(b"\0")) - {b""}):
        path = Path(os.fsdecode(raw))
        source.update(raw + b"\0")
        try:
            mode = path.lstat().st_mode
        except (FileNotFoundError, NotADirectoryError):
            source.update(b"missing\0")
            continue
        if stat.S_ISLNK(mode):
            data = os.readlink(raw)
        elif stat.S_ISREG(mode):
            data = path.read_bytes()
        else:
            raise ValueError("Unsupported non-file input. Inspect manually.")
        source.update(str(mode).encode() + b"\0" + hashlib.sha256(data).digest())
    return {
        "worktree": str(Path.cwd()),
        "branch": git("branch", "--show-current").decode().rstrip(),
        "head": git("rev-parse", "HEAD").decode().strip(),
        "index": hashlib.sha256(index).hexdigest(),
        "source": source.hexdigest(),
        "conflicts": bool(git("ls-files", "-u")),
        "changes": git("status", "--porcelain=v1", "-uall").decode().splitlines(),
    }


def directory(task, create=False):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", task):
        raise ValueError("Use a short lowercase task key.")
    if git("rev-parse", "--show-prefix").strip():
        raise ValueError("Run at the task worktree root.")
    if git("ls-files", "--", ".local/workflow"):
        raise ValueError("Private workflow files tracked. Stop and investigate.")
    folder = Path(".local/workflow/tasks") / task
    for path in [*reversed(folder.parents), folder]:
        if path == Path("."):
            continue
        if path.is_symlink():
            raise ValueError("Refusing a symlink in the checkpoint path.")
        if create:
            path.mkdir(mode=0o700, exist_ok=True)
        if path.exists() and path != Path(".local"):
            info = path.stat()
            if info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError("Workflow directories must be owner-only.")
    return folder


def latest(task):
    folder = directory(task)
    numbers = [int(p.stem) for p in folder.glob("*.json") if p.stem.isdecimal()]
    if not numbers:
        return 0, None
    revision = max(numbers)
    path = folder / f"{revision}.json"
    if path.is_symlink() or not path.is_file():
        raise ValueError("Unsafe checkpoint file.")
    info = path.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Checkpoint must be owner-only.")
    record = json.loads(path.read_text(encoding="utf-8"))
    if (record["version"] != 1 or record["task"] != task
            or record["revision"] != revision):
        raise ValueError("Checkpoint identity mismatch.")
    number = record["remote"]["number"]
    if number is not None and (type(number) is not int or number < 1):
        raise ValueError("Invalid saved PR number.")
    required = {"at", "scope", "authority_ref", "done", "evidence", "blockers", "next"}
    if not required.issubset(record):
        raise ValueError("Incomplete checkpoint.")
    return revision, record


def append(task, previous, record):
    # WF20: publish only a complete file. Two writers cannot replace each other.
    folder = directory(task, create=True)
    target = folder / f"{previous + 1}.json"
    git("check-ignore", "-q", "--", str(target))
    with tempfile.NamedTemporaryFile(dir=folder, delete=False, mode="w") as temp:
        try:
            git("check-ignore", "-q", "--", temp.name)
            json.dump(dict(record, task=task, version=1, revision=previous + 1), temp)
            temp.write("\n")
            temp.flush()
            os.fsync(temp.fileno())
            os.link(temp.name, target)
        finally:
            os.unlink(temp.name)
    return target

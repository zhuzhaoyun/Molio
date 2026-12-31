"""Run one tar stream inside a clean macOS 15 clone. No NAT or shared folders."""
import argparse
import hashlib
import io
import os
from pathlib import Path
import re
import signal
import socket
import subprocess as sp
import tarfile
import tempfile
import time
import uuid

ROOT = Path.home() / "Library/Application Support/MolioCI"
TART = str(ROOT / "tart.app/Contents/MacOS/tart")
ENV = {
    "HOME": str(Path.home()),
    "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
    "TART_HOME": str(ROOT / "tart"),
    "TART_NO_AUTO_PRUNE": "1",
    "TART_NO_TELEMETRY": "1",
    "LANG": "en_US.UTF-8",
}
IMAGE = "molio-ci-15"
SCRIPT = Path(__file__).with_name("check.sh")

# Xenova/bge-small-zh-v1.5 @ 75c43b069aac4d136ba6bc1122f995fedcfd2781
# Only these four public files may cross into a release guest. No home directory,
# existing model cache, symlink metadata or caller-supplied tar entries.
MODEL = {
    "config.json": "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f",
    "tokenizer_config.json": "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
    "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
    "onnx/model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
}


def model_archive(directory, target):
    with tarfile.open(target, "x") as archive:
        for name, expected in MODEL.items():
            src = directory / name
            if src.is_symlink() or not src.is_file() or src.stat().st_size > 25_000_000:
                raise ValueError("Missing or invalid offline model: " + name)
            data = src.read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError("Unexpected offline model digest: " + name)
            info = tarfile.TarInfo(".molio/models/Xenova/bge-small-zh-v1.5/" + name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return target


def tart(*args, **options):
    options.setdefault("timeout", 90)
    options.setdefault("check", True)
    return sp.run([TART, *args], env=ENV, **options)


def fetch(commit, directory):
    # Fetch only public Git objects. No credentials, host checkout, hooks or
    # evaluation of PR code. The hash is independently selected by the watcher.
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("Expected a full Git commit ID")
    env = dict(ENV, HOME=directory, GIT_CONFIG_NOSYSTEM="1",
               GIT_TERMINAL_PROMPT="0", GIT_CONFIG_GLOBAL="/dev/null")

    def git(*args, **kw):
        return sp.run(["/usr/bin/git", "-c", "core.hooksPath=/dev/null",
                       "-c", "http.version=HTTP/1.1", *args], cwd=directory,
                      check=kw.pop("check", True), timeout=kw.pop("timeout", 60), env=env, **kw)

    git("init", "--quiet", "--bare", "--template=")
    # Optional, read-only seed of a previously approved main commit. No host
    # worktree, development repository or local Git configuration is shared.
    seed = ROOT / "baseline.git"
    if seed.is_dir() and not seed.is_symlink():
        git("fetch", "--quiet", "--no-tags", "--depth=1", str(seed), "main:refs/heads/base")
    cached = git("cat-file", "-e", commit + "^{commit}", check=False, stderr=sp.DEVNULL)
    for attempt in range(0 if cached.returncode == 0 else 2):
        try:
            git("fetch", "--depth=1", "--no-tags",
                "https://github.com/zhuzhaoyun/Molio.git", commit, timeout=300)
            break
        except (sp.TimeoutExpired, sp.CalledProcessError):
            if attempt:
                raise
            time.sleep(5)
    if git("rev-parse", commit if cached.returncode == 0 else "FETCH_HEAD", stdout=sp.PIPE).stdout.decode().strip() != commit:
        raise RuntimeError("Unexpected commit")
    source = Path(directory) / "source.tar"
    git("archive", "--format=tar", "--output=" + str(source), commit)
    return source


def boot(name, link):
    # An unconnected-to-the-world datagram pair. No bridge to the host, local
    # network or Internet. The Tart guest agent uses a separate VM socket.
    return sp.Popen([TART, "run", "--no-graphics", "--no-clipboard", "--no-audio",
                     "--no-usb-accessories", "--net-fd", str(link.fileno()), name],
                    env=ENV, pass_fds=(link.fileno(),), stdin=sp.DEVNULL)


def wait_ready(name, process):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("VM exited before startup")
        try:
            result = tart("exec", name, "/usr/bin/sw_vers", "-productVersion",
                          stdout=sp.PIPE, stderr=sp.DEVNULL, timeout=8, check=False)
            if result.returncode == 0:
                if not result.stdout.strip().startswith(b"15."):
                    raise RuntimeError("Expected macOS 15")
                print("Ready: macOS", result.stdout.decode().strip(), flush=True)
                return
        except sp.TimeoutExpired:
            pass
        time.sleep(3)
    raise TimeoutError("Tart guest agent not ready")


def transfer(name, archive, prepare, release=False):
    target = 'cd "$HOME"' if prepare else 'mkdir "$HOME/source" && cd "$HOME/source"'
    # The guest agent can drop long stdin streams. Separate bounded transfers
    # also let us replace an incomplete chunk without appending it twice.
    digest = hashlib.sha256()
    payload = '"$HOME/.molio-transfer-' + uuid.uuid4().hex + '"'
    tart("exec", name, "/bin/bash", "-ec", "mkdir " + payload)
    with archive.open("rb") as data:
        for index, block in enumerate(iter(lambda: data.read(4 * 1024 * 1024), b"")):
            digest.update(block)
            dest = payload + "/part-%06d" % index
            for attempt in range(3):
                try:
                    tart("exec", "-i", name, "/bin/bash", "-ec", "cat > " + dest,
                         input=block, timeout=30)
                    break
                except sp.CalledProcessError:
                    if attempt == 2:
                        raise
                    time.sleep(1)
            if index % 64 == 0:
                print("Transferred part", index, flush=True)
    receive = target + ''' || exit 1
payload=''' + payload + '''
cat "$payload"/part-* > "$payload/archive"
echo "''' + digest.hexdigest() + '''  $payload/archive" | /usr/bin/shasum -a 256 -c -
/usr/bin/tar -xf "$payload/archive"
rm -f "$payload"/part-* "$payload/archive"
rmdir "$payload"
/bin/sync'''
    tart("exec", name, "/bin/bash", "-ec", receive, timeout=300)
    if prepare:
        tart("exec", name, "/bin/bash", "-ec", 'test -x "$HOME/kit/node/bin/node" && test -x "$HOME/kit/bin/pnpm"')
    else:
        # Do not let the checkout supply or select the test script.
        tart("exec", name, "/bin/bash", "-ec", SCRIPT.read_text(), "check.sh",
             "release" if release else "pr", timeout=1200)


def run(archive, prepare=False, model=None):
    name = "molio-once-" + uuid.uuid4().hex
    tart("clone", "molio-sequoia" if prepare else IMAGE, name)
    keep = False
    try:
        tart("set", name, "--cpu", "4", "--memory", "8192")
        peer, link = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
        with peer, link:
            process = boot(name, link)
            try:
                wait_ready(name, process)
                if model:
                    transfer(name, model, True)
                transfer(name, archive, prepare, bool(model))
            finally:
                if process.poll() is None:
                    tart("stop", name, "--timeout", "25", check=False, timeout=40)
                process.wait(timeout=40)
        if prepare:
            tart("rename", name, IMAGE)
            keep = True
    finally:
        if not keep:
            # Only this process's successful clone. Never prune images or data.
            tart("delete", name)


def interrupted(*_):
    raise InterruptedError("Stopped")


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupted)
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", type=Path, help="Trusted offline dependencies, no source or credentials")
    mode.add_argument("--commit")
    mode.add_argument("--test-archive", type=Path, help="Local smoke test only, no GitHub result")
    parser.add_argument("--release-smoke", action="store_true", help="Run the unpacked release gate")
    parser.add_argument("--test-model-dir", type=Path, help="Staged public model for local tests")
    args = parser.parse_args()
    if args.test_model_dir and not (args.test_archive and args.release_smoke):
        parser.error("--test-model-dir requires --test-archive and --release-smoke")
    if args.prepare:
        if args.release_smoke:
            parser.error("Do not run tests in the template")
        run(args.prepare.resolve(strict=True), prepare=True)
    else:
        with tempfile.TemporaryDirectory(prefix="molio-ci-", dir=ROOT) as tmp:
            model = None
            if args.release_smoke:
                model = model_archive(args.test_model_dir or ROOT / "release-model", Path(tmp) / "model.tar")
            run(args.test_archive.resolve(strict=True) if args.test_archive else fetch(args.commit, tmp),
                model=model)

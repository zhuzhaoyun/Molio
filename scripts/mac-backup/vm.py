"""Run one tar stream inside a clean macOS 15 clone. No NAT or shared folders."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import signal
import socket
import subprocess as sp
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


def transfer(name, archive, prepare):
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
        tart("exec", name, "/bin/bash", "-ec", SCRIPT.read_text(), timeout=1200)


def run(archive, prepare=False):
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
                transfer(name, archive, prepare)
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
    args = parser.parse_args()
    if args.prepare:
        run(args.prepare.resolve(strict=True), prepare=True)
    elif args.test_archive:
        run(args.test_archive.resolve(strict=True))
    else:
        with tempfile.TemporaryDirectory(prefix="molio-ci-", dir=ROOT) as tmp:
            run(fetch(args.commit, tmp))

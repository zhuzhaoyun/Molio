"""Install a user-scoped, serialized launch agent, only after a real offline smoke run."""
from pathlib import Path
import os
import plistlib
import re
import shutil
import subprocess
import sys

HOME = Path.home()
HERE = Path(__file__).resolve().parent
ROOT = HOME / "Library/Application Support/MolioCI"
LABEL = "io.molio.mac-backup"
PLIST = HOME / "Library/LaunchAgents" / (LABEL + ".plist")


def install(commit):
    if not re.fullmatch("[a-f0-9]{40}", commit):
        raise ValueError("Supply the reviewed, merged commit to smoke test")
    if PLIST.is_symlink() or PLIST.exists() or (ROOT / "worker").exists():
        raise RuntimeError("Already installed. Stop and review the previous installation first.")
    if (not ROOT.is_dir() or ROOT.is_symlink() or ROOT.stat().st_uid != os.getuid()
            or ROOT.stat().st_mode & 0o077):
        raise RuntimeError("Expected a private CI directory (0700) owned by the current user")
    user = subprocess.check_output(["/opt/homebrew/bin/gh", "api", "--hostname", "github.com",
                                    "user", "--jq", ".id"], text=True).strip()
    if not re.fullmatch("[1-9][0-9]*", user):
        raise ValueError("Expected a numeric GitHub account ID")
    subprocess.run(["/usr/bin/python3", "-I", "-B", str(HERE / "vm.py"),
                    "--commit", commit], check=True)
    target = ROOT / "worker"
    target.mkdir(mode=0o700)
    for name in ["api.mjs", "worker.mjs", "policy.mjs", "release.mjs", "vm.py", "check.sh"]:
        shutil.copyfile(HERE / name, target / name)
    conf = {
        "Label": LABEL,
        "ProgramArguments": ["/opt/homebrew/bin/node", str(target / "worker.mjs")],
        "WorkingDirectory": str(target),
        "RunAtLoad": True,
        "StartInterval": 90,
        "ProcessType": "Background",
        "EnvironmentVariables": {
            "PATH": "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": str(HOME),
            "MOLIO_MAC_BACKUP_USER_ID": user,
        },
    }
    PLIST.parent.mkdir(exist_ok=True)
    with PLIST.open("xb") as out:
        plistlib.dump(conf, out)
    subprocess.run(["/bin/launchctl", "bootstrap", "gui/" + str(os.getuid()), str(PLIST)], check=True)
    print("Installed", LABEL, "for GitHub account ID", user)
    print("Enable MOLIO_MAC_BACKUP_USER_ID on GitHub only after validation.")


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 2:
        raise SystemExit("usage: install.py <trusted-commit>")
    install(sys.argv[1])

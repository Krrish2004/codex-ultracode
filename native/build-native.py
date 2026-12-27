"""Build the client and its exec helper on a native release runner."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib

REV = "cc8ab2ea5654c15673ca3095fee461c88429a0c3"
ROOT = Path(__file__).resolve().parent
OUT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / "bin"

def run(*args):
    subprocess.run(args, check=True)

def get(url, file, sha):
    run("curl", "-qfsSL", "--retry", "3", url, "-o", file)
    if hashlib.sha256(file.read_bytes()).hexdigest() != sha:
        raise RuntimeError("Checksum mismatch for " + str(file))

def main(work):
    source = work / "source"
    run("git", "init", "-q", source)
    os.chdir(source)
    run("git", "fetch", "--depth=1", "https://github.com/openai/codex.git", REV)
    run("git", "-c", "core.autocrlf=false", "checkout", "--detach", REV)
    run("git", "apply", "--check", ROOT / "ultracode.patch")
    run("git", "apply", ROOT / "ultracode.patch")
    crate = source / "codex-rs"
    toolchain = tomllib.loads((crate / "rust-toolchain.toml").read_text())["toolchain"]["channel"]
    run("rustup", "toolchain", "install", toolchain, "--profile", "minimal")
    os.environ.update(RUSTUP_TOOLCHAIN=toolchain, GITHUB_WORKSPACE=str(source), RUNNER_TEMP=str(work),
                      CARGO_PROFILE_DEV_DEBUG="0", CARGO_INCREMENTAL="0")
    target = next(s.split(": ")[1] for s in subprocess.check_output(["rustc","-vV"], text=True).splitlines() if s.startswith("host:"))
    win = "windows" in target
    suffix = ".exe" if win else ""
    lock = tomllib.loads((crate / "Cargo.lock").read_text())
    version, = [p["version"] for p in lock["package"] if p["name"] == "v8"]
    digest = source / "third_party/v8" / ("rusty_v8_" + version.replace(".","_") + "_release_manifests.sha256")
    names = {name: sha for sha,name in (row.split() for row in digest.read_text().splitlines() if row.strip())}
    profile = "ptrcomp_sandbox_release_" + target
    base = f"https://github.com/openai/codex/releases/download/rusty-v8-v{version}/"
    manifest = "rusty_v8_" + profile + ".sha256"
    get(base + manifest, work / manifest, names[manifest])
    names = {name: sha for sha,name in (row.split() for row in (work/manifest).read_text().splitlines() if row.strip())}
    for var, name in [
        ("RUSTY_V8_ARCHIVE", ("rusty_v8_" if win else "librusty_v8_") + profile + (".lib.gz" if win else ".a.gz")),
        ("RUSTY_V8_SRC_BINDING_PATH", "src_binding_" + profile + ".rs"),
    ]:
        get(base + name, work/name, names[name])
        os.environ[var] = str(work/name)
    run(sys.executable, source / ".github/scripts/prebuilt_v8_source.py")
    os.chdir(crate)
    run("cargo","build","--locked","--target-dir",work/"target","-p","codex-cli","-p","codex-exec-server-cli",
        "--bin","codex","--bin","codex-exec-server")
    OUT.mkdir(parents=True,exist_ok=True)
    for name in ["codex","codex-exec-server"]:
        shutil.copy2(work/"target/debug"/(name+suffix),OUT/(name+suffix))
    if win:
        run("rustc","--edition=2021",ROOT.parent/"maintenance/workflow-shim.rs","-o",OUT/"codex-workflow.exe")
    run(OUT/("codex"+suffix),"--version")

if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="uc-build-") as directory:
        try:
            main(Path(directory).resolve())
        finally:
            os.chdir(ROOT)

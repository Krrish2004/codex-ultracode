// Windows needs an executable rather than a .cmd script for direct child-process dispatch.
use std::process::Command;
fn main() -> std::io::Result<()> {
    let exe = std::env::current_exe()?;
    let root = exe.parent().and_then(|p| p.parent()).ok_or_else(|| std::io::Error::other("Missing installation directory"))?;
    let result = Command::new(root.join("runtime/node.exe"))
        .arg(root.join("bin/portable-cli.mjs"))
        .args(std::env::args_os().skip(1))
        .status()?;
    std::process::exit(result.code().unwrap_or(1));
}

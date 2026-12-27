import { execFileSync } from "node:child_process";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readlinkSync, realpathSync, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";

type Access = "private" | "owner-write";
type Kind = "directory" | "file" | "socket";

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function unsafe(file: string): Error {
  return new Error(`Expected a private or owner-writable path with trusted ownership and permissions (no symlinks): ${file}`);
}

function ancestors(file: string): string[] {
  const parent = path.dirname(file);
  return parent === file ? [file] : [...ancestors(parent), file];
}

function canonicalUnixAlias(file: string): string {
  if (process.platform !== "darwin") return file;
  const alias = /^\/(tmp|var)(?=\/|$)/.exec(file)?.[0];
  if (alias && lstatSync(alias).isSymbolicLink()) {
    if (path.resolve("/", readlinkSync(alias)) !== "/private" + alias) throw unsafe(alias);
    return "/private" + file;
  }
  return file;
}

const readOnlyAclRights = new Set([
  "read", "list", "search", "execute", "readattr", "readextattr", "readsecurity", "synchronize",
  "file_inherit", "directory_inherit", "limit_inherit", "only_inherit",
]);

// APFS ACLs can grant access beyond the POSIX mode. The system listing escapes
// control characters in pathnames and exposes explicit ACEs with -e.
function darwinAcl(files: string[], access: Access): void {
  if (process.platform !== "darwin" || !files.length) return;
  let listing: string;
  try {
    listing = execFileSync("/bin/ls", ["-dbeln", ...files], {
      env: { LC_ALL: "C" }, encoding: "utf8", timeout: 1500, maxBuffer: 65536,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw unsafe(files[0]!);
  }
  for (const line of listing.split("\n")) {
    if (!/^\s/.test(line)) continue;
    const entry = /^\s+\d+: .* (allow|deny) ([a-z_,]+)$/.exec(line);
    if (!entry || (entry[1] === "allow" &&
        (access === "private" || entry[2]!.split(",").some(right => !readOnlyAclRights.has(right))))) {
      throw unsafe(files[0]!);
    }
  }
}

function unixDirectory(file: string, access: Access, create: boolean): void {
  const uid = process.getuid?.();
  if (uid === undefined) throw unsafe(file);
  const parents = ancestors(file);
  let checkedParents = false;
  for (const [index, dir] of parents.entries()) {
    let info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info && !checkedParents) {
      darwinAcl(parents.slice(0, index), "owner-write");
      checkedParents = true;
    }
    if (!info && create) {
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      info = lstatSync(dir);
    }
    info ??= lstatSync(dir);
    if (!info.isDirectory()) throw unsafe(dir);
    if (dir === file) {
      if (info.uid !== uid || (info.mode & (access === "private" ? 0o077 : 0o022))) throw unsafe(dir);
    } else if ((info.uid !== 0 && info.uid !== uid) || ((info.mode & 0o022) && !(info.mode & 0o1000))) {
      throw unsafe(dir);
    }
  }
  if (access === "private") {
    darwinAcl(parents.slice(0, -1), "owner-write");
    darwinAcl([file], "private");
  } else {
    darwinAcl(parents, access);
  }
}

// Windows PowerShell 5.1 uses the OS security descriptors and local access token.
// The fixed command receives literal paths through the environment, never as script text.
const windowsAclScript = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = 'S-1-5-18'
$administrators = 'S-1-5-32-544'
$installer = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$trusted = @($user.Value, $system, $administrators, $installer)
$target = $env:CODEX_WORKFLOW_ACL_PATH
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($target))
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -notin @('NTFS', 'ReFS')) { throw 'Unsupported volume' }
$parts = New-Object 'System.Collections.Generic.List[string]'
for ($item = $target; $item; $item = [IO.Path]::GetDirectoryName($item)) { $parts.Insert(0, $item) }
foreach ($item in $parts) {
  $leaf = $item -eq $target
  $entry = $null
  try {
    $entry = Get-Item -LiteralPath $item -Force
  } catch [System.Management.Automation.ItemNotFoundException] {
    if ($env:CODEX_WORKFLOW_ACL_CREATE -ne '1') {
      'MISSING'
      exit 0
    }
  }
  if (!$entry) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($user)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($user.Value, $system, $administrators)) {
      $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($sid), 'FullControl',
        'ContainerInherit, ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
    }
    [void][IO.Directory]::CreateDirectory($item, $acl)
    $entry = Get-Item -LiteralPath $item -Force
  }
  if (!$entry -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid path' }
  if ((!$leaf -or $env:CODEX_WORKFLOW_ACL_KIND -eq 'directory') -ne [bool]$entry.PSIsContainer) { throw 'Invalid type' }
  [byte[]]$binary = (Get-Acl -LiteralPath $item).GetSecurityDescriptorBinaryForm()
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($binary, 0)
  if (!$descriptor.Owner -or $null -eq $descriptor.DiscretionaryAcl) { throw 'Missing ACL' }
  if ($leaf) {
    if ($descriptor.Owner.Value -ne $user.Value) { throw 'Invalid owner' }
  } elseif ($descriptor.Owner.Value -notin $trusted) { throw 'Invalid ancestor owner' }
  foreach ($ace in $descriptor.DiscretionaryAcl) {
    if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback) { throw 'Unsupported ACE' }
    if ($ace.AceQualifier -eq 'AccessDenied') { continue }
    if ($ace.AceQualifier -ne 'AccessAllowed') { throw 'Unsupported ACE' }
    if ($ace.SecurityIdentifier.Value -in $trusted) { continue }
    $inheritOnly = $ace.AceFlags -band [Security.AccessControl.AceFlags]::InheritOnly
    if ($inheritOnly -and (!$leaf -or $ace.SecurityIdentifier.Value -eq 'S-1-3-0')) { continue }
    if ($leaf -and $env:CODEX_WORKFLOW_ACL_ACCESS -eq 'private') { throw 'Shared ACL' }
    # Write, delete, permission changes and generic write/all. At a drive root,
    # creating unrelated siblings is fine. It does not permit replacing a child.
    $mask = if ($item -eq [IO.Path]::GetPathRoot($item)) { 0x500D0150 } else { 0x500D0156 }
    if ($ace.AccessMask -band $mask) { throw 'Writable ACL' }
  }
}
$user.Value
`, "utf16le").toString("base64");

// Use local DOS paths. Reject device paths, alternate streams and ambiguous Win32 names.
function localWindowsPath(value: string): boolean {
  return /^[a-z]:\\/i.test(value) &&
    value.slice(3).split("\\").every(part => !/[:*?"<>|]|[. ]$/.test(part));
}

let windowsSystemDirectory: string | undefined;

function systemDirectory(): string {
  if (windowsSystemDirectory) return windowsSystemDirectory;
  // The Windows loader maps kernel32.dll as a KnownDLL at process startup.
  // Node reports the loaded module's path through the OS, independent of env and PATH.
  const { sharedObjects } = process.report.getReport() as { sharedObjects?: string[] };
  const modules = sharedObjects?.filter(file => path.basename(file).toLowerCase() === "kernel32.dll");
  if (modules?.length !== 1) throw new Error("Cannot locate Windows system directory");
  const system = path.dirname(modules[0]!);
  if (!localWindowsPath(system) || !/^(System32|SysWOW64)$/i.test(path.basename(system))) {
    throw new Error("Invalid Windows system directory");
  }
  windowsSystemDirectory = system;
  return system;
}

function windowsTrust(file: string, kind: Exclude<Kind, "socket">, access: Access, create = false): string {
  if (!localWindowsPath(file)) throw unsafe(file);
  let result: string;
  try {
    const system = systemDirectory();
    const windows = path.dirname(system);
    const powershell = path.join(system, "WindowsPowerShell", "v1.0");
    const executable = path.join(powershell, "powershell.exe");
    if (!lstatSync(executable).isFile() || realpathSync.native(executable).toLowerCase() !== executable.toLowerCase()) {
      throw unsafe(executable);
    }
    result = execFileSync(executable, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", windowsAclScript,
    ], {
      cwd: system, encoding: "utf8", windowsHide: true, timeout: 4000, maxBuffer: 8192,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        SystemRoot: windows,
        WINDIR: windows,
        PSModulePath: path.join(powershell, "Modules"),
        CODEX_WORKFLOW_ACL_PATH: file,
        CODEX_WORKFLOW_ACL_KIND: kind,
        CODEX_WORKFLOW_ACL_ACCESS: access,
        CODEX_WORKFLOW_ACL_CREATE: create ? "1" : "0",
      },
    }).trim();
  } catch {
    // An unavailable ACL provider or inaccessible path is untrusted.
    throw unsafe(file);
  }
  if (result === "MISSING") throw Object.assign(new Error(`Path does not exist: ${file}`), { code: "ENOENT" });
  if (/^S-1-\d+(?:-\d+)+$/.test(result)) return result;
  throw unsafe(file);
}

export function trustedDirectory(input: string, access: Access, create = false): { path: string; owner: string } {
  const file = path.resolve(input);
  if (process.platform === "win32") {
    const owner = windowsTrust(file, "directory", access, create);
    return { path: realpathSync.native(file), owner };
  }
  const resolved = canonicalUnixAlias(file);
  unixDirectory(resolved, access, create);
  return { path: resolved, owner: String(process.getuid!()) };
}

export function trustedSocket(file: string): BigIntStats {
  const info = lstatSync(file, { bigint: true });
  // Legacy Unix listeners can use a permissive socket mode. Their containing
  // directory is checked separately for private access before connecting.
  if (!info.isSocket() || BigInt(process.getuid?.() ?? -1) !== info.uid || info.nlink !== 1n) throw unsafe(file);
  return info;
}

function checkFile(info: BigIntStats, file: string, access: Access): void {
  if (!info.isFile() || info.ino === 0n || info.nlink !== 1n ||
      (process.platform !== "win32" && (BigInt(process.getuid?.() ?? -1) !== info.uid ||
      (info.mode & (access === "private" ? 0o077n : 0o022n))))) throw unsafe(file);
}

function fileSnapshot(file: string, access: Access): BigIntStats {
  if (process.platform === "win32") windowsTrust(file, "file", access);
  const info = lstatSync(file, { bigint: true });
  checkFile(info, file, access);
  darwinAcl([file], access);
  return info;
}

export function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.ino !== 0n && before.dev === after.dev && before.ino === after.ino;
}

const readFlags = constants.O_RDONLY |
  (process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));

async function verifyHandle(file: string, handle: FileHandle, access: Access, before: BigIntStats): Promise<void> {
  const after = await handle.stat({ bigint: true });
  checkFile(after, file, access);
  if (!sameFile(before, after)) throw unsafe(file);
}

// Verify a newly created file before writing any private data. On Windows its
// inherited permissions depend on the parent's inheritable ACL entries.
export async function verifyPrivateFile(file: string, handle: FileHandle): Promise<void> {
  await verifyHandle(file, handle, "private", fileSnapshot(file, "private"));
}

// Callers verify the containing directory before opening a file. The handle
// check also detects replacement between inspecting the path and opening it.
export async function openTrustedFile(file: string, access: Access): Promise<FileHandle> {
  const before = fileSnapshot(file, access);
  const handle = await open(file, readFlags);
  try {
    await verifyHandle(file, handle, access, before);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export function readTrustedFileSync(file: string, access: Access, maxBytes: number): Buffer {
  const before = fileSnapshot(file, access);
  const fd = openSync(file, readFlags);
  try {
    const after = fstatSync(fd, { bigint: true });
    checkFile(after, file, access);
    if (!sameFile(before, after) || after.size > BigInt(maxBytes)) throw unsafe(file);
    const size = Number(after.size);
    const data = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== size) throw unsafe(file);
    return data.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

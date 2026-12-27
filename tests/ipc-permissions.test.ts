import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openTrustedFile, readTrustedFileSync, trustedDirectory } from "../src/ipc/permissions.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "workflow-permissions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Windows rejects untrusted ACL grants independently of the environment's Windows directory", { skip: process.platform !== "win32" }, async (t) => {
  const root = await fixture(t);
  const system = process.env.SystemRoot!;
  const windir = process.env.WINDIR;
  const icacls = path.join(system, "System32", "icacls.exe");
  const env = { ...process.env };
  try {
    process.env.SystemRoot = root;
    process.env.WINDIR = root;
    const dir = trustedDirectory(path.join(root, "data"), "private", true);
    assert.match(dir.owner, /^S-1-/);
    const file = path.join(dir.path, "data");
    await writeFile(file, "secret", { flag: "wx" });
    execFileSync(icacls, [file, "/grant", "*S-1-5-32-545:(R)"], { env });
    assert.equal(readTrustedFileSync(file, "owner-write", 6).toString(), "secret");
    assert.throws(() => readTrustedFileSync(file, "private", 6), /trusted/i);
    delete process.env.SystemRoot;
    delete process.env.WINDIR;
    assert.equal(trustedDirectory(dir.path, "private").owner, dir.owner);
    execFileSync(icacls, [dir.path, "/grant", "*S-1-5-32-545:(M)"], { env });
    assert.throws(() => trustedDirectory(dir.path, "owner-write"), /trusted/i);
  } finally {
    process.env.SystemRoot = system;
    if (windir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = windir;
  }
});

test("trusted paths support private creation and reject ancestor links, hard links and oversized files", async (t) => {
  const root = await fixture(t);
  const dir = trustedDirectory(path.join(root, "private", "child"), "private", true);
  const file = path.join(dir.path, "data");
  await writeFile(file, "secret", { flag: "wx", mode: 0o600 });
  assert.equal(readTrustedFileSync(file, "private", 6).toString(), "secret");
  assert.throws(() => readTrustedFileSync(file, "private", 5), /trusted/i);
  const fd = await openTrustedFile(file, "private");
  await fd.close();
  await link(file, path.join(dir.path, "other"));
  await assert.rejects(openTrustedFile(file, "private"), /trusted/i);
  const alias = path.join(root, "alias");
  await symlink(path.dirname(dir.path), alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => trustedDirectory(path.join(alias, "child"), "private"), /trusted/i);
});

test("Unix distinguishes public-readable paths from shared write access", { skip: process.platform === "win32" }, async (t) => {
  const dir = trustedDirectory(path.join(await fixture(t), "data"), "private", true).path;
  await chmod(dir, 0o755);
  assert.equal(trustedDirectory(dir, "owner-write").owner, String(process.getuid!()));
  assert.throws(() => trustedDirectory(dir, "private"), /private/i);
  await chmod(dir, 0o777);
  assert.throws(() => trustedDirectory(dir, "owner-write"), /trusted/i);
});

test("macOS rejects an ACL that grants access beyond a private mode", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = trustedDirectory(path.join(await fixture(t), "data"), "private", true).path;
  execFileSync("/bin/chmod", ["+a", "everyone allow list,search", dir]);
  assert.throws(() => trustedDirectory(dir, "private"), /private/i);
});

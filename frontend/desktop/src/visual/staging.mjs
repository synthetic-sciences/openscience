// Chromium requires a synchronous save path during will-download. On Windows,
// chmod cannot restrict the other accounts that can read a file. Create the
// folder with a protected, inheritable DACL and recheck it before each use.
// The fixed program never interprets the path as PowerShell source.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const acl = `
$ErrorActionPreference = 'Stop'
$dir = $env:OSC_STAGING
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$rights = [System.Security.AccessControl.FileSystemRights]::FullControl
$flags = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
if ($env:OSC_CREATE -eq '1') {
  $security = [System.Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($user)
  $security.SetAccessRuleProtection($true, $false)
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($user, $rights, $flags, 'None', 'Allow')
  $security.AddAccessRule($rule)
  [void][System.IO.Directory]::CreateDirectory($dir, $security)
}
$attributes = [System.IO.File]::GetAttributes($dir)
if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -or -not ($attributes -band [System.IO.FileAttributes]::Directory)) { exit 1 }
$read = [System.IO.Directory]::GetAccessControl($dir)
$raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($read.GetSecurityDescriptorBinaryForm(), 0)
if (-not $read.AreAccessRulesProtected -or -not $user.Equals($raw.Owner) -or $raw.DiscretionaryAcl.Count -ne 1) { exit 1 }
$ace = $raw.DiscretionaryAcl[0]
if ($ace.AceType -ne 'AccessAllowed' -or -not $user.Equals($ace.SecurityIdentifier) -or $ace.AccessMask -ne [int]$rights) { exit 1 }
if ($ace.AceFlags -ne [System.Security.AccessControl.AceFlags]'ObjectInherit, ContainerInherit') { exit 1 }
[Console]::Write('private')
`

function windowsPrivate(dir, create) {
  const root = process.env.SystemRoot
  if (!root || !/^[a-z]:\\/i.test(root) || !/^[a-z]:\\/i.test(dir)) return false
  const system = path.join(root, "System32")
  const binary = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
  const result = execFileSync(binary, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", acl], {
    env: { SystemRoot: root, WINDIR: root, OSC_STAGING: dir, OSC_CREATE: create ? "1" : "0" },
    cwd: system,
    windowsHide: true,
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
  })
  return result === "private"
}

// Stale transfers are never resumed. The parent is the desktop's profile.
export function resetStage(dir) {
  if (process.platform === "win32" && !/^[a-z]:\\/i.test(dir)) throw new Error("Local staging folder required")
  fs.rmSync(dir, { recursive: true, force: true })
  if (process.platform === "win32") {
    if (!windowsPrivate(dir, true)) throw new Error("Could not create a private browser folder")
    return
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
}

export function checkStage(dir, kind) {
  try {
    if (!fs.existsSync(dir)) resetStage(dir)
    const stat = fs.lstatSync(dir, { bigint: true })
    if (stat.isDirectory()) {
      if (process.platform !== "win32" && (stat.mode & 0o777n) === 0o700n) return
      if (process.platform === "win32" && windowsPrivate(dir, false)) {
        const after = fs.lstatSync(dir, { bigint: true })
        if (after.isDirectory() && stat.dev === after.dev && stat.ino === after.ino) return
      }
    }
  } catch {
    // Do not expose shell errors, profile paths or account details to a page.
  }
  throw new Error("The " + kind + " folder is not private")
}

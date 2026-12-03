import { execFile } from "node:child_process";
import { join } from "node:path";

const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = [Threading.Mutex]::new($false, "Global\RadiusAdmission-$sid-$($request.id)")
$owned = $false
try {
  try { $owned = $mutex.WaitOne(10000) }
  catch [Threading.AbandonedMutexException] { $owned = $true }
  if (!$owned) { throw 'Timed out waiting for the admission mutex.' }
  if ($request.namespace -cnotmatch '^(canvas-v2|test-v2-[a-f0-9]{32})$') {
    throw 'Invalid admission registry namespace.'
  }
  if ($request.namespace -ceq 'canvas-v2') {
    $legacy = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Radius\DeploymentAdmissions\v1')
    if ($null -ne $legacy) {
      try {
        if ($legacy.ValueCount -ne 0) {
          [Console]::Write('"legacy-admission"')
          return
        }
      } finally { $legacy.Dispose() }
    }
  }
  $path = "Software\Radius\DeploymentAdmissions\$($request.namespace)"
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path, $true)
  try {
    $current = $null
    if ($null -ne $key -and $key.GetValueNames() -contains $request.id) {
      if ($key.GetValueKind($request.id) -ne [Microsoft.Win32.RegistryValueKind]::String) {
        throw 'Invalid admission registry value type.'
      }
      $current = $key.GetValue($request.id)
    }
    if ($request.operation -eq 'read') {
      if ($null -eq $current) { [Console]::Write('null') }
      elseif ($current -is [string]) { [Console]::Write($current) }
      else { throw 'Invalid admission registry value.' }
      return
    }
    if ($request.operation -eq 'acquire' -and $null -ne $current) {
      [Console]::Write('false')
      return
    }
    if ($request.operation -eq 'compare' -and ($null -eq $current -or $current -cne $request.expected)) {
      [Console]::Write('false')
      return
    }
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class RadiusRegistry {
  [DllImport("advapi32.dll")]
  public static extern int RegFlushKey(SafeRegistryHandle key);
}
'@
    if ($request.operation -eq 'acquire') {
      if ($null -eq $key) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($path) }
      # A failed earlier retirement may be visible but not yet durable.
      $status = [RadiusRegistry]::RegFlushKey($key.Handle)
      if ($status -ne 0) { throw [ComponentModel.Win32Exception]::new($status) }
      $key.SetValue($request.id, $request.value, [Microsoft.Win32.RegistryValueKind]::String)
    } elseif ($request.operation -eq 'compare') {
      if ($null -eq $request.value) { $key.DeleteValue($request.id, $true) }
      else { $key.SetValue($request.id, $request.value, [Microsoft.Win32.RegistryValueKind]::String) }
    } else {
      throw 'Invalid admission registry operation.'
    }
    $status = [RadiusRegistry]::RegFlushKey($key.Handle)
    if ($status -ne 0) { throw [ComponentModel.Win32Exception]::new($status) }
    [Console]::Write('true')
  } finally {
    if ($null -ne $key) { $key.Dispose() }
  }
} finally {
  if ($owned) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
`;

const encodedScript = Buffer.from(script, "utf16le").toString("base64");

export type WindowsAdmissionRegistry = (
  request: { id: string; namespace: string } & (
    | { operation: "read" }
    | { operation: "acquire"; value: string }
    | { operation: "compare"; expected: string; value: string | null }
  )
) => Promise<unknown>;

export function createWindowsAdmissionRegistry(
  executable: string,
  args: string[]
): WindowsAdmissionRegistry {
  return (request) =>
    new Promise((resolve, reject) => {
      let inputError: Error | undefined;
      const child = execFile(
        executable,
        args,
        { timeout: 30_000, windowsHide: true, encoding: "utf8" },
        (error, stdout) => {
          if (error) {
            reject(
              new Error("Windows deployment admission storage failed.", {
                cause: error
              })
            );
            return;
          }
          if (inputError) {
            reject(inputError);
            return;
          }
          try {
            const result: unknown = JSON.parse(stdout);
            if (result === "legacy-admission") {
              reject(
                new Error(
                  "Legacy Radius registry admissions remain. Reconcile from the original preview before upgrading."
                )
              );
              return;
            }
            resolve(result);
          } catch (cause) {
            reject(
              new Error("Windows deployment admission returned invalid data.", {
                cause
              })
            );
          }
        }
      );
      child.stdin
        ?.on("error", (error) => {
          inputError = error;
        })
        .end(JSON.stringify(request));
    });
}

export const windowsAdmissionRegistry: WindowsAdmissionRegistry = async (
  request
) => {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error("Cannot locate Windows admission storage.");
  return createWindowsAdmissionRegistry(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encodedScript
    ]
  )(request);
};

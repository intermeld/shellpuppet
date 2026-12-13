# Run inside the test session. ProcessConsoleHostProcess (49) identifies
# the console server attached to the caller. The two low bits are flags.
$ErrorActionPreference = 'Stop'
Add-Type -Namespace ShellPuppetTest -Name ConsoleHost -MemberDefinition @'
[DllImport("ntdll.dll")]
public static extern int NtQueryInformationProcess(IntPtr process, int informationClass,
    out IntPtr value, int length, IntPtr returnLength);
'@

$self = [Diagnostics.Process]::GetCurrentProcess()
$value = [IntPtr]::Zero
$status = [ShellPuppetTest.ConsoleHost]::NtQueryInformationProcess(
    $self.Handle, 49, [ref]$value, [IntPtr]::Size, [IntPtr]::Zero)
$hostPid = $value.ToInt64() -band -4
if ($status -ne 0 -or $hostPid -le 0) {
    throw "No console host for process $PID (status $status, value $value)"
}
$hostProcess = Get-Process -Id $hostPid
$started = [DateTimeOffset]::new($hostProcess.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
[Console]::WriteLine("$PID $hostPid $started $($hostProcess.ProcessName) HOST_READY")
[void][Console]::ReadLine()

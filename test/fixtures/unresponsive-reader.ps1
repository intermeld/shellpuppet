# Both processes leave stdin unread, so the supervisor's forwarding pipe can fill.
$ErrorActionPreference = 'Stop'
$dir = $env:TEST_READER_DIR
$role = if ($env:TEST_READER_CHILD -eq $dir) { 'child' } else { 'parent' }
function Publish-Pid([string]$name, [int]$id) {
    $marker = Join-Path $dir $name
    [IO.File]::WriteAllText("$marker.tmp", [string]$id)
    [IO.File]::Move("$marker.tmp", $marker)
}

if ($role -eq 'parent') {
    Publish-Pid 'parent.pid' $PID
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
    # The inspector's switches and its base64 command contain no spaces within an argument.
    $start.Arguments = ([Environment]::GetCommandLineArgs() | Select-Object -Skip 1) -join ' '
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.EnvironmentVariables['TEST_READER_CHILD'] = $dir
    $child = [Diagnostics.Process]::Start($start)
    try { Publish-Pid 'child.pid' $child.Id } finally { $child.Dispose() }
} else {
    Publish-Pid 'child.ready' $PID
}
$stop = Join-Path $dir 'stop'
while (![IO.File]::Exists($stop)) { [Threading.Thread]::Sleep(20) }

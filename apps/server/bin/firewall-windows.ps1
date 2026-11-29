$ErrorActionPreference = 'Stop'
$inputRule = [Console]::In.ReadToEnd() | ConvertFrom-Json
$id = [Guid]::ParseExact([string]$inputRule.id, 'D').ToString()
$name = 'OpenWorkspace-LAN-' + $id
$owner = 'Open Workspace private listener lease ' + $id
$task = 'OpenWorkspace-LAN-expiry-' + $id
$ps = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'

# Cleanup is stored in Task Scheduler independently of both the monitor and its installation paths.
# All interpolated values below come from the canonical GUID above.
$remove = @'
$ErrorActionPreference='Stop'
function Get-LeaseObject($kind, $name) {
  try {
    if ($kind -eq 'rule') { return Get-NetFirewallRule -PolicyStore PersistentStore -Name $name -ErrorAction Stop }
    return Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop
  } catch {
    if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
  }
}
function Remove-LeaseObject($kind, $name) {
  $object = Get-LeaseObject $kind $name
  if ($null -eq $object -or $object.Description -cne '%OWNER%') { return }
  try {
    if ($kind -eq 'rule') { Remove-NetFirewallRule -InputObject $object -ErrorAction Stop }
    else { Unregister-ScheduledTask -InputObject $object -Confirm:$false -ErrorAction Stop }
  } catch {
    # The monitor and the SYSTEM expiry can observe the same object before either deletes it.
    $remaining = Get-LeaseObject $kind $name
    if ($null -ne $remaining -and $remaining.Description -ceq '%OWNER%') { throw }
  }
}
foreach ($n in @('%PREFIX%-tcp','%PREFIX%-udp')) { Remove-LeaseObject 'rule' $n }
'@
$remove = $remove.Replace('%PREFIX%', $name).Replace('%OWNER%', $owner)
$finish = $remove + [Environment]::NewLine + "Remove-LeaseObject 'task' '$task'"
if ($inputRule.op -eq 'remove') {
  & ([ScriptBlock]::Create($finish))
  return
}
if ($inputRule.op -ne 'add') { throw 'Unknown firewall operation.' }
$end = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$inputRule.expires)
$seconds = ($end - [DateTimeOffset]::UtcNow).TotalSeconds
if ($seconds -le 0 -or $seconds -gt 62) { throw 'Invalid firewall lease deadline.' }
if (Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue) { throw 'The lease name is in use.' }
$entries = @($inputRule.endpoints)
if ($entries.Count -lt 1 -or $entries.Count -gt 2) { throw 'Invalid listener count.' }
foreach ($e in $entries) {
  if ($e.protocol -cnotin @('tcp','udp') -or $e.ports -notmatch '^\d{1,5}(-\d{1,5})?$' -or $e.name.IndexOfAny([char[]]'*?[]') -ge 0) { throw 'Invalid listener.' }
  $address = @(Get-NetIPAddress -AddressFamily IPv4 -IPAddress $e.ip -ErrorAction Stop)
  if ($address.Count -ne 1 -or $address[0].InterfaceAlias -cne $e.name) { throw 'The LAN address no longer belongs to this adapter.' }
  $profile = Get-NetConnectionProfile -InterfaceIndex $address[0].InterfaceIndex
  if ($profile.NetworkCategory -notin @('Private','DomainAuthenticated')) { throw 'The enrolled adapter needs a Private or Domain network profile.' }
  $category = if ($profile.NetworkCategory -eq 'Private') { 'Private' } else { 'Domain' }
  if ((Get-NetFirewallProfile -PolicyStore ActiveStore -Name $category).Enabled -ne 'True') { throw 'Windows Firewall must be active for this network profile.' }
  if (Get-NetFirewallRule -PolicyStore PersistentStore -Name ($name+'-'+$e.protocol) -ErrorAction SilentlyContinue) { throw 'The firewall rule name is in use.' }
}
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($finish))
$action = New-ScheduledTaskAction -Execute $ps -Argument ("-NoProfile -NonInteractive -EncodedCommand " + $encoded)
$triggers = @((New-ScheduledTaskTrigger -Once -At $end.LocalDateTime),(New-ScheduledTaskTrigger -AtStartup))
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
try {
  foreach ($e in $entries) {
    $argsRule = @{
      Name = $name+'-'+$e.protocol; DisplayName = 'Open Workspace LAN '+$e.protocol; Description = $owner;
      PolicyStore = 'PersistentStore'; Direction = 'Inbound'; Action = 'Allow'; Enabled = 'False'; Profile = @('Private','Domain');
      LocalAddress = $e.ip; LocalPort = $e.ports; RemoteAddress = $e.subnet; InterfaceAlias = $e.name; Protocol = $e.protocol;
      EdgeTraversalPolicy = 'Block'
    }
    New-NetFirewallRule @argsRule | Out-Null
  }
  # Reserve deletion only after staging disabled rules. A late enable cannot recreate a deleted rule.
  Register-ScheduledTask -TaskName $task -Description $owner -Action $action -Trigger $triggers -User 'SYSTEM' -RunLevel Highest -Settings $settings | Out-Null
  foreach ($e in $entries) {
    if ([DateTimeOffset]::UtcNow -ge $end) { throw 'The firewall lease expired before activation.' }
    Enable-NetFirewallRule -PolicyStore PersistentStore -Name ($name+'-'+$e.protocol) -ErrorAction Stop | Out-Null
  }
} catch {
  & ([ScriptBlock]::Create($remove))
  throw
}

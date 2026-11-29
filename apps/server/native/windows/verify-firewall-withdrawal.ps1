param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference = 'Stop'
if ($env:WORKSPACE_TEST_FIREWALL_HOST -ne 'github-hosted') { throw 'Use a disposable hosted Windows installer job.' }
Import-Module NetSecurity -ErrorAction Stop
$observation = @{ expired = $false; rule = ''; task = '' }
function Remove-NetFirewallRule {
  param($InputObject, [string]$ErrorAction)
  $rule = $InputObject.Name
  if ($rule -notmatch '^OpenWorkspace-LAN-([0-9a-f-]{36})-tcp$') { throw 'Unexpected proof rule.' }
  $observation.rule = $rule
  $observation.task = 'OpenWorkspace-LAN-expiry-' + $Matches[1]
  # The monitor has already read its native rule. Force the independently registered SYSTEM task to win.
  Start-ScheduledTask -TaskName $observation.task
  $until = [DateTime]::UtcNow.AddSeconds(45)
  while (Get-ScheduledTask -TaskName $observation.task -ErrorAction SilentlyContinue) {
    if ([DateTime]::UtcNow -gt $until) { throw 'Native expiry did not finish.' }
    Start-Sleep -Milliseconds 200
  }
  if (Get-NetFirewallRule -Name $rule -PolicyStore PersistentStore -ErrorAction SilentlyContinue) { throw 'Native expiry left its owned rule.' }
  $observation.expired = $true
  NetSecurity\Remove-NetFirewallRule -PolicyStore PersistentStore -Name $rule -ErrorAction Stop
}
& $Helper
if (!$observation.expired) { throw 'The independent expiry did not run between the read and delete.' }
if (Get-NetFirewallRule -Name $observation.rule -PolicyStore ActiveStore -ErrorAction SilentlyContinue) { throw 'The withdrawn rule still admits traffic.' }

param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference = 'Stop'
if ($env:WORKSPACE_TEST_FIREWALL_HOST -ne 'github-hosted') { throw 'Use a disposable hosted Windows installer job.' }
# Preload the native cmdlets in this scope so that the helper does not import a
# second Enable-NetFirewallRule over the interception while resolving its own firewall queries.
Import-Module NetSecurity -ErrorAction Stop
$observation = @{ entered = $false; expired = $false; rule = '' }
function Enable-NetFirewallRule {
  param([string]$PolicyStore,[string]$Name,[string]$ErrorAction)
  if ($Name -notmatch '^OpenWorkspace-LAN-([0-9a-f-]{36})-tcp$') { throw 'Unexpected proof rule.' }
  $taskName = 'OpenWorkspace-LAN-expiry-' + $Matches[1]
  $observation.entered = $true
  $observation.rule = $Name
  $before = Get-NetFirewallRule -Name $Name -PolicyStore $PolicyStore
  if ($before.Enabled -ne 'False') { throw 'The staged rule already permits traffic.' }
  Start-ScheduledTask -TaskName $taskName
  $until = [DateTime]::UtcNow.AddSeconds(35)
  while (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    if ([DateTime]::UtcNow -gt $until) { throw 'Timed out waiting for native cleanup.' }
    Start-Sleep -Milliseconds 200
  }
  if (Get-NetFirewallRule -Name $Name -PolicyStore $PolicyStore -ErrorAction SilentlyContinue) { throw 'The expiry left its staged rule installed.' }
  $observation.expired = $true
  NetSecurity\Enable-NetFirewallRule -Name $Name -PolicyStore $PolicyStore -ErrorAction Stop
}
$failure = $null
try { & $Helper } catch { $failure = $_ }
if (!$observation.expired) {
  throw "Expiry did not finish before publication (enable intercepted: $($observation.entered); native result: $failure)."
}
if (!$failure) { throw 'The publisher accepted a staged rule already withdrawn by expiry.' }
if (Get-NetFirewallRule -PolicyStore ActiveStore -Name $observation.rule -ErrorAction SilentlyContinue) {
  throw 'Expired native input admission was restored.'
}

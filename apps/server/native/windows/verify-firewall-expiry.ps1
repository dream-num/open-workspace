param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference = 'Stop'
if ($env:WORKSPACE_TEST_FIREWALL_HOST -ne 'github-hosted') { throw 'Use a disposable hosted Windows installer job.' }
$script:expired = $false
function Enable-NetFirewallRule {
  param([string]$PolicyStore,[string]$Name,[string]$ErrorAction)
  if ($Name -notmatch '^OpenWorkspace-LAN-([0-9a-f-]{36})-tcp$') { throw 'Unexpected proof rule.' }
  $taskName = 'OpenWorkspace-LAN-expiry-' + $Matches[1]
  $before = Get-NetFirewallRule -Name $Name -PolicyStore $PolicyStore
  if ($before.Enabled -ne 'False') { throw 'The staged rule already permits traffic.' }
  Start-ScheduledTask -TaskName $taskName
  $until = [DateTime]::UtcNow.AddSeconds(35)
  while (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    if ([DateTime]::UtcNow -gt $until) { throw 'Timed out waiting for native cleanup.' }
    Start-Sleep -Milliseconds 200
  }
  $script:expired = $true
  NetSecurity\Enable-NetFirewallRule -Name $Name -PolicyStore $PolicyStore -ErrorAction Stop
}
$rejected = $false
try { & $Helper } catch { $rejected = $true }
if (!$rejected -or !$script:expired) { throw 'Expected expiration to win before publication.' }
if (Get-NetFirewallRule -PolicyStore ActiveStore -Name 'OpenWorkspace-LAN-*' -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' }) {
  throw 'Expired native input admission was restored.'
}

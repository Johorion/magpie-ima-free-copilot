# ima 客户端 UI 代领：插件在 HTTP 层领不到（服务端 403），只能在官方客户端里点。
# 用法：powershell -NoProfile -File claim-via-client.ps1 [-TimeoutSeconds 40]
# 输出最后一行：RESULT=CLICKED|NO-BUTTON|NO-WINDOW|NO-CLIENT|NO-A11Y
param([int]$TimeoutSeconds = 40)

$ErrorActionPreference = 'SilentlyContinue'
$exe = 'D:\ima\ima.copilot\ima.copilot.exe'
if (-not (Test-Path $exe)) { 'RESULT=NO-CLIENT'; exit 0 }

function Get-ClientWindow {
  $p = Get-Process -Name 'ima.copilot' | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p) { return $p }
  return $null
}

$p = Get-ClientWindow
if (-not $p) {
  Start-Process -FilePath $exe -ArgumentList '--force-renderer-accessibility' | Out-Null
  for ($i = 0; $i -lt $TimeoutSeconds; $i++) {
    Start-Sleep -Seconds 2
    $p = Get-ClientWindow
    if ($p) { break }
  }
}
if (-not $p) { 'RESULT=NO-WINDOW'; exit 0 }

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $p.Id)
$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
if (-not $win) { 'RESULT=NO-WINDOW'; exit 0 }

function Get-All {
  $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
}

$all = Get-All
if ($all.Count -lt 50) {
  # 客户端没开无障碍树；不能强行改已开着的进程，交给下次带 --force-renderer-accessibility 启动
  'RESULT=NO-A11Y'
  exit 0
}

# 1) 打开「每日登录福利」标签页；没有就先点「设置」
function Open-ActivityTab {
  $tab = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '每日登录福利')))
  if (-not $tab) {
    $set = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '设置')))
    if ($set) {
      $pat = $set.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $pat.Invoke()
      Start-Sleep -Seconds 2
    }
    $tab = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '每日登录福利')))
  }
  if ($tab) {
    $pat = $tab.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $pat.Invoke()
    Start-Sleep -Seconds 2
    return $true
  }
  return $false
}
$opened = Open-ActivityTab

# 2) 找可点的领取按钮：名字带 签到/领取，且不是「已领取」这种纯文本
$clicked = $null
$all = Get-All
foreach ($e in $all) {
  if ($e.Current.ControlType.ProgrammaticName -ne 'ControlType.Button') { continue }
  $n = ($e.Current.Name -replace '\s+', ' ').Trim()
  if (-not $n) { continue }
  if ($n -match '已领取|已签到|待解锁') { continue }
  if ($n -match '签到|领取|立即') {
    try {
      $pat = $e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $pat.Invoke()
      $clicked = $n
      Start-Sleep -Seconds 3
      break
    } catch { }
  }
}

if ($clicked) { 'RESULT=CLICKED|' + $clicked }
elseif (-not $opened) { 'RESULT=NO-TAB' }
else { 'RESULT=NO-BUTTON' }
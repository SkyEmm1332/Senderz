$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$port = if ($env:PHONEBRIDGE_PORT) { [int]$env:PHONEBRIDGE_PORT } else { 4790 }
$url = "http://localhost:$port"
$logDir = Join-Path $root 'data\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$outLog = Join-Path $logDir 'server.out.log'
$errLog = Join-Path $logDir 'server.err.log'

$script:proc = $null
$script:startedByUs = $false

function Test-Server {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $async = $client.BeginConnect('127.0.0.1', $port, $null, $null)
    if ($async.AsyncWaitHandle.WaitOne(400)) {
      $client.EndConnect($async)
      $client.Close()
      return $true
    }
    $client.Close()
    return $false
  } catch {
    return $false
  }
}

function Start-Server {
  if (Test-Server) { return }
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) {
    [System.Windows.Forms.MessageBox]::Show(
      'Node.js est introuvable. Installez-le depuis https://nodejs.org puis relancez PhoneBridge.',
      'PhoneBridge'
    )
    return
  }
  $script:proc = Start-Process -FilePath $node.Source `
    -ArgumentList 'server/index.js' `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -PassThru `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog
  $script:startedByUs = $true
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-Server) { break }
  }
}

function Stop-Server {
  if ($script:startedByUs -and $script:proc -and -not $script:proc.HasExited) {
    try { $script:proc.Kill() } catch { }
  }
}

Start-Server

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Application
$notify.Text = 'PhoneBridge'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$open = $menu.Items.Add('Ouvrir PhoneBridge')
$open.add_Click({ Start-Process $url })

$copy = $menu.Items.Add('Copier l''adresse')
$copy.add_Click({ [System.Windows.Forms.Clipboard]::SetText($url) })

$restart = $menu.Items.Add('Redémarrer le serveur')
$restart.add_Click({
  Stop-Server
  Start-Sleep -Milliseconds 600
  Start-Server
  $notify.ShowBalloonTip(2000, 'PhoneBridge', 'Serveur redémarré.', 'Info')
})

$null = $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$quit = $menu.Items.Add('Quitter')
$quit.add_Click({
  Stop-Server
  $notify.Visible = $false
  $notify.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$notify.ContextMenuStrip = $menu
$notify.add_DoubleClick({ Start-Process $url })
$notify.ShowBalloonTip(3000, 'PhoneBridge', "Démarré : $url", 'Info')

[System.Windows.Forms.Application]::Run()

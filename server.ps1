param(
  [int]$Port = 8080
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$DataDir = Join-Path $Root 'data'
$DbPath = Join-Path $DataDir 'db.json'

if (-not (Test-Path $DataDir)) {
  New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}

$MimeTypes = @{
  '.html' = 'text/html; charset=utf-8'
  '.css'  = 'text/css; charset=utf-8'
  '.js'   = 'application/javascript; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'
  '.svg'  = 'image/svg+xml'
  '.png'  = 'image/png'
}

function Send-HttpResponse {
  param(
    [System.Net.Sockets.NetworkStream]$Stream,
    [int]$StatusCode,
    [string]$StatusText,
    [string]$ContentType,
    [byte[]]$BodyBytes
  )
  $Header = "HTTP/1.1 $StatusCode $StatusText`r`nContent-Type: $ContentType`r`nContent-Length: $($BodyBytes.Length)`r`nCache-Control: no-store`r`nConnection: close`r`n`r`n"
  $HeaderBytes = [System.Text.Encoding]::ASCII.GetBytes($Header)
  $Stream.Write($HeaderBytes, 0, $HeaderBytes.Length)
  if ($BodyBytes.Length -gt 0) {
    $Stream.Write($BodyBytes, 0, $BodyBytes.Length)
  }
  $Stream.Flush()
}

$Listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
$Listener.Start()

Write-Host "LeadPulse server running at http://127.0.0.1:$Port/"
Write-Host "Press Ctrl+C to stop."

try {
  while ($true) {
    $Client = $Listener.AcceptTcpClient()
    try {
      $Stream = $Client.GetStream()
      $Stream.ReadTimeout = 5000
      $Buffer = New-Object byte[] 65536
      $TotalRead = 0
      $HeaderEnd = -1

      while ($TotalRead -lt $Buffer.Length) {
        $Read = $Stream.Read($Buffer, $TotalRead, $Buffer.Length - $TotalRead)
        if ($Read -le 0) { break }
        $TotalRead += $Read
        $CurrentText = [System.Text.Encoding]::ASCII.GetString($Buffer, 0, $TotalRead)
        $HeaderEnd = $CurrentText.IndexOf("`r`n`r`n")
        if ($HeaderEnd -ge 0) { break }
      }

      if ($HeaderEnd -lt 0) {
        $Client.Close()
        continue
      }

      $HeaderText = [System.Text.Encoding]::ASCII.GetString($Buffer, 0, $HeaderEnd)
      $Lines = $HeaderText -split "`r`n"
      $RequestLine = $Lines[0] -split ' '
      $Method = $RequestLine[0].ToUpperInvariant()
      $RawUrl = if ($RequestLine.Length -ge 2) { $RequestLine[1] } else { '/' }
      $Path = ($RawUrl -split '\?')[0]

      $ContentLength = 0
      foreach ($Line in $Lines) {
        if ($Line -match '^Content-Length:\s*(\d+)') {
          $ContentLength = [int]$Matches[1]
        }
      }

      $BodyStart = $HeaderEnd + 4
      $BodyBytes = New-Object byte[] $ContentLength
      $AlreadyHave = [Math]::Min($ContentLength, $TotalRead - $BodyStart)
      if ($AlreadyHave -gt 0) {
        [Array]::Copy($Buffer, $BodyStart, $BodyBytes, 0, $AlreadyHave)
      }
      $Offset = $AlreadyHave
      while ($Offset -lt $ContentLength) {
        $Read = $Stream.Read($BodyBytes, $Offset, $ContentLength - $Offset)
        if ($Read -le 0) { break }
        $Offset += $Read
      }

      if ($Path -eq '/api/state') {
        if ($Method -eq 'GET') {
          if (Test-Path $DbPath) {
            $JsonBytes = [System.IO.File]::ReadAllBytes($DbPath)
            Send-HttpResponse -Stream $Stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes $JsonBytes
          } else {
            $MissingBytes = [System.Text.Encoding]::UTF8.GetBytes('{"missing":true}')
            Send-HttpResponse -Stream $Stream -StatusCode 404 -StatusText 'Not Found' -ContentType 'application/json; charset=utf-8' -BodyBytes $MissingBytes
          }
        }
        elseif ($Method -eq 'POST') {
          $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
          $BodyStr = $Utf8NoBom.GetString($BodyBytes)
          [System.IO.File]::WriteAllText($DbPath, $BodyStr, $Utf8NoBom)
          $AckBytes = $Utf8NoBom.GetBytes('{"ok":true}')
          Send-HttpResponse -Stream $Stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes $AckBytes
        }
        else {
          $ErrBytes = [System.Text.Encoding]::UTF8.GetBytes('Method Not Allowed')
          Send-HttpResponse -Stream $Stream -StatusCode 405 -StatusText 'Method Not Allowed' -ContentType 'text/plain; charset=utf-8' -BodyBytes $ErrBytes
        }
        $Client.Close()
        continue
      }

      if ($Path -eq '/') { $Path = '/index.html' }
      $RelPath = $Path.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
      $FullPath = [System.IO.Path]::GetFullPath((Join-Path $Root $RelPath))

      if (-not $FullPath.StartsWith($Root, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $FullPath -PathType Leaf)) {
        $NotFoundBytes = [System.Text.Encoding]::UTF8.GetBytes('Not Found')
        Send-HttpResponse -Stream $Stream -StatusCode 404 -StatusText 'Not Found' -ContentType 'text/plain; charset=utf-8' -BodyBytes $NotFoundBytes
        $Client.Close()
        continue
      }

      $Ext = [System.IO.Path]::GetExtension($FullPath).ToLowerInvariant()
      $Mime = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { 'application/octet-stream' }
      $FileBytes = [System.IO.File]::ReadAllBytes($FullPath)
      Send-HttpResponse -Stream $Stream -StatusCode 200 -StatusText 'OK' -ContentType $Mime -BodyBytes $FileBytes
      $Client.Close()
    }
    catch {
      try { $Client.Close() } catch {}
    }
  }
}
finally {
  $Listener.Stop()
}

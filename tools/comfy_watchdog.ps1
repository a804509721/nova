$ErrorActionPreference = "SilentlyContinue"
$dir = "D:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI"
$py  = Join-Path $dir ".venv\Scripts\python.exe"
$log = "D:\nova\designs\comfy_watchdog.log"

$ok = $false
try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:8188/system_stats" -TimeoutSec 6 -UseBasicParsing
    $ok = ($r.StatusCode -eq 200)
} catch { $ok = $false }

if (-not $ok) {
    # 端口没人应答才拉起来，避免重复起
    Start-Process -FilePath $py -ArgumentList "main.py","--port","8188" -WorkingDirectory $dir -WindowStyle Hidden
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  8188 无应答，已重启 ComfyUI" | Out-File -Append -Encoding utf8 $log
} else {
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  ok" | Out-File -Append -Encoding utf8 $log
}

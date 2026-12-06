$ErrorActionPreference = "SilentlyContinue"
# D 盘整理过，Comfy-Desktop 可能在 D:\02_AI应用\ 下；按候选探测，别再写死
$cands = @(
    "D:\02_AI应用\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI",
    "D:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI",
    "C:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI"
)
$dir = $cands | Where-Object { Test-Path (Join-Path $_ "main.py") } | Select-Object -First 1
$py  = Join-Path $dir ".venv\Scripts\python.exe"
$log = "D:\nova\designs\comfy_watchdog.log"

if (-not $dir) {
    "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  找不到 ComfyUI 目录，跳过" | Out-File -Append -Encoding utf8 $log
    exit 0
}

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

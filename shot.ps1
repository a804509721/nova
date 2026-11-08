Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
Write-Output ("Resolution: " + $b.Width + "x" + $b.Height)
$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.X, $b.Y, 0, 0, $b.Size)
$bmp.Save("C:\Users\zhaoxg\WorkBuddy\2026-11-07-16-29-36\nova\desktop-screenshot.png")
$g.Dispose()
$bmp.Dispose()
Write-Output "saved"

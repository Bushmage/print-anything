# PrintAnything's side of Windows scanning. Prints one line of JSON per result.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$in = $env:PRINTANYTHING_INPUT | ConvertFrom-Json
function Say($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush() }
function Prop($from, $id) { foreach ($p in $from.Properties) { if ($p.PropertyID -eq $id) { return $p } } }
function Get-Prop($from, $id) { try { $p = Prop $from $id; if ($p) { return $p.Value } } catch { } ; return $null }
function Set-Prop($to, $id, $value) { try { $p = Prop $to $id; if ($p -and -not $p.IsReadOnly) { $p.Value = $value; return $true } } catch { } ; return $false }
function Find-Device($manager, $id) { foreach ($d in $manager.DeviceInfos) { if ($d.DeviceID -eq $id) { return $d.Connect() } } ; throw 'The scanner is not connected' }

$manager = New-Object -ComObject WIA.DeviceManager
switch ($env:PRINTANYTHING_JOB) {
  'list' {
    foreach ($d in $manager.DeviceInfos) {
      if ($d.Type -ne 1) { continue } # 2 and 3 are cameras
      $name = Get-Prop $d 7
      Say @{ id = [string]$d.DeviceID; name = [string]$name }
    }
  }
  'describe' {
    $device = Find-Device $manager $in.id
    $item = $device.Items.Item(1)
    $dpis = @()
    $p = Prop $item 6147
    if ($p) {
      try {
        if ($p.SubType -eq 1) { foreach ($r in 75, 100, 150, 200, 300, 600, 1200, 2400) { if ($r -ge $p.SubTypeMin -and $r -le $p.SubTypeMax) { $dpis += $r } } }
        elseif ($p.SubType -eq 2) { foreach ($v in $p.SubTypeValues) { $dpis += [int]$v } }
      } catch { }
    }
    Say @{ handling = [int](Get-Prop $device 3086); width = [int](Get-Prop $device 3074); height = [int](Get-Prop $device 3075); feederWidth = [int](Get-Prop $device 3076); feederHeight = [int](Get-Prop $device 3077); dpis = $dpis }
  }
  'scan' {
    $png = '{B96B3CAF-0728-11D3-9D7B-0000F81EF32E}'
    $n = 0
    try {
      $device = Find-Device $manager $in.id
      $select = 2
      if ($in.feeder) { $select = 1; if ($in.duplex) { $select = 5 } } # 1 feeder, 2 glass, 4 both sides
      if ((Prop $device 3088) -and -not (Set-Prop $device 3088 $select) -and $in.duplex) { [void](Set-Prop $device 3088 4) }
      if ($in.feeder) { [void](Set-Prop $device 3096 1) } # hand over one page at a time
      $item = $device.Items.Item(1)
      [void](Set-Prop $item 6146 $(if ($in.gray) { 2 } else { 1 }))
      [void](Set-Prop $item 6147 $in.dpi)
      [void](Set-Prop $item 6148 $in.dpi)
      [void](Set-Prop $item 6149 0)
      [void](Set-Prop $item 6150 0)
      [void](Set-Prop $item 6151 $in.width)
      [void](Set-Prop $item 6152 $in.height)
      do {
        $image = $item.Transfer($png)
        if ($image.FormatID -ne $png) { # many drivers only know BMP
          $convert = New-Object -ComObject WIA.ImageProcess
          $convert.Filters.Add($convert.FilterInfos.Item('Convert').FilterID)
          $convert.Filters.Item(1).Properties.Item('FormatID').Value = $png
          $image = $convert.Apply($image)
        }
        $n++
        $file = Join-Path $in.dir ('p{0:d4}.png' -f $n)
        $image.SaveFile($file)
        Say @{ file = $file; dpi = [int](Get-Prop $item 6147) }
      } while ($in.feeder)
    } catch {
      $e = $_.Exception
      while ($e.InnerException) { $e = $e.InnerException }
      Say @{ error = [int]$e.HResult; message = [string]$e.Message }
    }
  }
}

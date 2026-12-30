const { execFile } = require('child_process')

// Windows knows whether a printer is reachable and which USB devices are present. Scanners show up as
// plain keyboards, so they are recognised by maker (USB vendor id).
const SCANNER_MAKERS = { '0C2E': 'Honeywell', '05E0': 'Zebra', '05F9': 'Datalogic', '1EAB': 'Newland', '065A': 'Opticon' }
const WINDOWS_QUERY = `
$ErrorActionPreference = 'SilentlyContinue'
$p = @(Get-CimInstance Win32_Printer | ForEach-Object { @{ name = $_.Name; offline = [bool]($_.WorkOffline -or $_.PrinterStatus -eq 7) } })
$s = @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.Present -and $_.DeviceID -match '^USB\\\\VID_(${Object.keys(SCANNER_MAKERS).join('|')})&' -and $_.DeviceID -notmatch '&MI_' } | ForEach-Object { $_.DeviceID.Substring(8, 4) })
@{ printers = $p; scanners = $s } | ConvertTo-Json -Depth 4 -Compress`

function windowsDevices() {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], { windowsHide: true, timeout: 10000 }, (err, out) => {
      try {
        const found = err ? null : JSON.parse(out)
        resolve(found && { ...found, scanners: found.scanners.map((id) => `${SCANNER_MAKERS[id.toUpperCase()] || 'Barcode'} scanner`) })
      } catch {
        resolve(null)
      }
    })
  })
}

module.exports = { windowsDevices }

// Settings → Devices on this computer: what is plugged in right now, as far as it can be known.
// A browser can't list printers or keyboard-type scanners by itself, so:
//  - desktop app: asks Windows for the printers and known scanners (window.pharmacyDesktop.deviceStatus)
//  - browser: a USB device chosen once with "Link" (WebUSB) is then followed live
//  - any setup: a scanner proves itself by scanning (keys arrive far faster than typing)
// Anything that can't be known is shown as "Not checked", never guessed.

const LINK_KEY = 'pharmacy-devices'
const SCAN_KEY = 'pharmacy-last-scan'
const load = (key) => {
  try {
    return JSON.parse(localStorage.getItem(key)) || {}
  } catch {
    return {}
  }
}
const save = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch { /* private window: only lasts until reload */ }
}

// ---- scanner detection ----
// A scanner types a whole code in one burst and ends with Enter or Tab.
const MAX_GAP_MS = 35
const MIN_LENGTH = 6
let burst = ''
let lastKey = 0
let lastScan = load(SCAN_KEY)
const scanListeners = new Set()

document.addEventListener('keydown', (e) => {
  if (!e.isTrusted || e.repeat) return
  const gap = e.timeStamp - lastKey
  if (e.key.length === 1) {
    burst = gap <= MAX_GAP_MS ? burst + e.key : e.key
    lastKey = e.timeStamp
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    if (burst.length >= MIN_LENGTH && gap <= MAX_GAP_MS * 2) {
      lastScan = { at: Date.now(), code: burst }
      save(SCAN_KEY, lastScan)
      scanListeners.forEach((fn) => fn(lastScan))
    }
    burst = ''
  }
}, true)

// ---- linked USB devices ----
const idOf = (d) => ({ vendorId: d.vendorId, productId: d.productId, serial: d.serialNumber || '', name: d.productName || d.manufacturerName || 'USB device' })
const isDevice = (d, l) => d.vendorId === l.vendorId && d.productId === l.productId && (d.serialNumber || '') === l.serial
const PRINTER_CLASS = 7

const on = (text) => ({ state: 'ok', label: 'Connected', text })
const off = (text) => ({ state: 'expired', label: 'Disconnected', text })
const unknown = (text) => ({ state: 'near', label: 'Not checked', text })

function linkedStatus(role, usb) {
  const l = load(LINK_KEY)[role]
  if (!l || !usb) return null
  return usb.some((d) => isDevice(d, l)) ? on(l.name) : off(`${l.name}: check the cable and that it is switched on.`)
}

function printerStatus(desktop, usb) {
  if (desktop) {
    const { printers, receiptPrinter } = desktop
    if (receiptPrinter) {
      const p = printers.find((x) => x.name === receiptPrinter)
      if (!p) return off(`${receiptPrinter} is not installed on this computer any more.`)
      if (p.offline === true) return off(`${p.name}: check the cable, power and paper.`)
      return p.offline === false ? on(p.name) : unknown(`${p.name} is installed. Print a test page to check it.`)
    }
    return unknown(printers.length ? 'Choose the receipt printer in the menu: File → Receipt printer.' : 'No printer is installed on this computer.')
  }
  return linkedStatus('printer', usb)
    || unknown(navigator.usb ? 'Link the USB printer once to see its status here, or print a test page.' : 'This browser cannot see printers. Print a test page to check it.')
}

const ago = (at) => {
  const min = Math.round((Date.now() - at) / 60000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  return new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function scannerStatus(desktop, usb) {
  const scanned = lastScan.at ? `Last scan ${ago(lastScan.at)}.` : ''
  if (desktop?.scanners?.length) return on(`${desktop.scanners.join(', ')}. ${scanned}`)
  const linked = linkedStatus('scanner', usb)
  if (linked) return { ...linked, text: `${linked.text} ${scanned}` }
  // A scan in the last few minutes is proof; an older one says nothing about now.
  if (lastScan.at && Date.now() - lastScan.at < 5 * 60000) return on(scanned)
  return unknown(`${scanned} Scan any barcode to check it.`)
}

function mediaStatus(list, kind, what) {
  if (!list) return unknown('This browser does not report it.')
  const found = list.filter((d) => d.kind === kind)
  return found.length ? on(found.map((d) => d.label).filter(Boolean).join(', ') || `${what} found`) : off(`No ${what.toLowerCase()} on this device.`)
}

// Fills `el` and keeps it up to date; returns a function that stops the updates.
export function mountDevices(el, { esc, modal, toast, printTest }) {
  el.innerHTML = `<div class="row"><h2 style="margin:0">Devices on this computer</h2><div class="spacer"></div><button type="button" data-refresh>Check again</button></div>
    <p class="muted small" style="margin:0">Status of the computer you are using now; each counter shows its own.</p>
    <div class="device-list" aria-live="polite"></div>`
  const list = el.querySelector('.device-list')
  let alive = true
  let seq = 0

  async function refresh() {
    const my = ++seq
    const [desktop, usb, media] = await Promise.all([
      window.pharmacyDesktop?.deviceStatus?.().catch(() => null),
      navigator.usb?.getDevices().catch(() => null),
      navigator.mediaDevices?.enumerateDevices?.().catch(() => null),
    ])
    if (!alive || my !== seq) return
    const links = load(LINK_KEY)
    // Inside the desktop app linking isn't available; Windows reports the devices instead.
    const linkButton = (role) => (!navigator.usb || window.pharmacyDesktop ? ''
      : links[role] ? `<button type="button" class="link" data-unlink="${role}">Unlink</button>`
        : `<button type="button" data-link="${role}">Link USB ${role}</button>`)
    const rows = [
      ['Receipt printer', printerStatus(desktop, usb), `${linkButton('printer')}<button type="button" data-print>Print test page</button>`],
      ['Barcode scanner', scannerStatus(desktop, usb), `${linkButton('scanner')}<button type="button" data-scan>Test scanner</button>`],
      ['Camera (barcodes)', mediaStatus(media, 'videoinput', 'Camera'), ''],
      ['Microphone (assistant)', mediaStatus(media, 'audioinput', 'Microphone'), ''],
      ['Internet', navigator.onLine ? on('') : off('Sales are kept on this device and sent when it is back.'), ''],
    ]
    list.innerHTML = rows.map(([name, s, buttons]) => `<div class="device-row"><div class="device-name"><b>${esc(name)}</b>
        <div class="muted small">${esc(s.text)}</div></div><span class="badge ${s.state}">${s.label}</span><div class="device-actions">${buttons}</div></div>`).join('')
  }

  async function link(role) {
    let device
    try {
      device = await navigator.usb.requestDevice({ filters: role === 'printer' ? [{ classCode: PRINTER_CLASS }] : [] })
    } catch (err) {
      if (err.name !== 'NotFoundError') toast(err.message, true) // NotFoundError: the list was closed
      return
    }
    save(LINK_KEY, { ...load(LINK_KEY), [role]: idOf(device) })
    toast(`${idOf(device).name} linked`)
    refresh()
  }

  function testScanner() {
    const m = modal(`<h2>Test scanner</h2><p data-result>Scan any barcode now.</p>
      <input data-in autocomplete="off" placeholder="Waiting for a scan…" aria-label="Scan here" style="width:100%">
      <div class="actions"><button type="button" data-close>Close</button></div>`, { onClose: () => scanListeners.delete(got) })
    const input = m.el.querySelector('[data-in]')
    const result = m.el.querySelector('[data-result]')
    const got = ({ code }) => {
      result.innerHTML = `<span class="badge ok">Working</span> Read <b>${esc(code)}</b>`
      input.value = ''
    }
    scanListeners.add(got)
    input.addEventListener('keydown', (e) => {
      // Tab-ending scanners would otherwise move the focus away.
      if (e.key === 'Tab' && input.value) e.preventDefault()
      if (e.key !== 'Enter' || !input.value) return
      result.textContent = 'That was typed, not scanned. Scan a barcode with the scanner.'
      input.value = ''
    })
  }

  el.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (!b) return
    if ('refresh' in b.dataset) refresh()
    else if ('print' in b.dataset) printTest()
    else if ('scan' in b.dataset) testScanner()
    else if (b.dataset.link) link(b.dataset.link)
    else if (b.dataset.unlink) {
      const { [b.dataset.unlink]: _, ...rest } = load(LINK_KEY)
      save(LINK_KEY, rest)
      refresh()
    }
  })

  const sources = [[navigator.usb, 'connect'], [navigator.usb, 'disconnect'], [navigator.mediaDevices, 'devicechange'], [window, 'online'], [window, 'offline']]
  sources.forEach(([t, ev]) => t?.addEventListener?.(ev, refresh))
  scanListeners.add(refresh)
  const timer = setInterval(() => document.visibilityState === 'visible' && refresh(), 15000)
  refresh()
  return () => {
    alive = false
    clearInterval(timer)
    scanListeners.delete(refresh)
    sources.forEach(([t, ev]) => t?.removeEventListener?.(ev, refresh))
  }
}

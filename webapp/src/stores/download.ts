import { encodeCardPath } from '../cardmode/scan'
import { toast } from './ui'
import { certificatePath, fetchUSB, isUsbConnected, readUSB } from './usb'

// Browser download navigations may skip the worker. Use the paired bulk
// endpoints directly, including while the HTTPS worker is unavailable.
export async function downloadFromPlayer(path?: string) {
  const name = path ? path.slice(path.lastIndexOf('/') + 1) : 'Disc-Host.cer'
  const url = path ? '/files' + encodeCardPath(path) : certificatePath
  let objectUrl: string | undefined
  try {
    if (isUsbConnected()) {
      const response = path ? await readUSB(path) : await fetchUSB(certificatePath)
      if (!response?.ok || (!path && response.headers.get('content-type')?.split(';')[0] !== 'application/pkix-cert'))
        throw Error('USB download failed')
      const blob = await response.blob()
      objectUrl = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'))
    }
    const anchor = document.createElement('a')
    anchor.href = objectUrl ?? url
    anchor.download = name
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } catch {
    toast('usb_download_failed', true)
  } finally {
    if (objectUrl) {
      const href = objectUrl
      setTimeout(() => URL.revokeObjectURL(href), 60000)
    }
  }
}

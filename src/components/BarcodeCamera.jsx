import { useEffect, useRef, useState } from 'react'
import { Camera } from 'lucide-react'
import Button from './ui/Button'
import Modal from './ui/Modal'
import ImeiScreenReader from './ImeiScreenReader'

export default function BarcodeCamera({ onScan, imeiField }) {
  const cameraVideoRef = useRef(null)
  const onScanRef = useRef(onScan)
  const [open, setOpen] = useState(false)
  const [readScreen, setReadScreen] = useState(false)
  const [cameraScanStatus, setCameraScanStatus] = useState('')
  const [cameraScanError, setCameraScanError] = useState('')

  useEffect(() => { onScanRef.current = onScan }, [onScan])

  useEffect(() => {
    if (!open || readScreen) return undefined

    let cancelled = false
    let localControls = null
    const videoElement = cameraVideoRef.current

    const startCameraScanner = async () => {
      setCameraScanError('')
      setCameraScanStatus('Preparing camera…')

      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setCameraScanError('Camera scanning needs a secure HTTPS connection and browser camera access. Use the external scanner or type the IMEI.')
        return
      }

      try {
        const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
          import('@zxing/browser'),
          import('@zxing/library')
        ])
        if (cancelled || !videoElement) return

        const hints = new Map()
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [
          BarcodeFormat.CODE_128,
          BarcodeFormat.CODE_39,
          BarcodeFormat.ITF,
          BarcodeFormat.EAN_13,
          BarcodeFormat.EAN_8,
          BarcodeFormat.DATA_MATRIX,
          BarcodeFormat.QR_CODE
        ])
        const reader = new BrowserMultiFormatReader(hints)
        setCameraScanStatus('Allow camera access, then point the back camera at the IMEI label.')

        const controls = await reader.decodeFromConstraints(
          {
            audio: false,
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: 1280 },
              height: { ideal: 720 }
            }
          },
          videoElement,
          (result) => {
            if (!result || cancelled) return
            const scannedValue = result.getText().trim()
            if (!scannedValue) return

            if (imeiField && !/^\d{15}$/.test(scannedValue)) {
              setCameraScanStatus('Scan one 15-digit IMEI barcode. Other barcodes are ignored.')
              return
            }
            cancelled = true
            setOpen(false)
            onScanRef.current(scannedValue)
          }
        )

        localControls = controls
        if (cancelled) {
          controls.stop()
          return
        }
        setCameraScanStatus('Scanning… keep the IMEI barcode inside the frame.')
      } catch (error) {
        if (cancelled) return
        const errorName = String(error?.name || '')
        const message = errorName === 'NotAllowedError' || errorName === 'PermissionDeniedError'
          ? 'Camera permission was denied. Allow camera access in your browser settings, or use the external scanner/type the IMEI.'
          : errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError'
            ? 'No camera was found on this device.'
            : 'Could not start the camera. Use the external scanner or type the IMEI.'
        setCameraScanError(message)
      }
    }

    startCameraScanner()

    return () => {
      cancelled = true
      localControls?.stop()
      const stream = videoElement?.srcObject
      stream?.getTracks?.().forEach(track => track.stop())
      if (videoElement) videoElement.srcObject = null
    }
  }, [open, imeiField, readScreen])

  return (
    <>
      <Button aria-label={imeiField ? 'Scan ' + imeiField + ' with camera' : 'Scan barcode with camera'}
        className="shrink-0" onClick={() => { setReadScreen(false); setOpen(true) }}>
        <Camera size={18} aria-hidden="true" />
        <span className={imeiField ? 'sm:sr-only' : ''}>Camera</span>
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={'Scan ' + (imeiField || 'phone IMEI')}
        footer={<Button onClick={() => setOpen(false)}>Close camera</Button>}>
        <div className="mb-3 grid grid-cols-2 gap-2">
          <Button aria-pressed={!readScreen} variant={readScreen ? 'secondary' : 'primary'}
            onClick={() => setReadScreen(false)}>Barcode</Button>
          <Button aria-pressed={readScreen} variant={readScreen ? 'primary' : 'secondary'}
            onClick={() => setReadScreen(true)}>Read numbers</Button>
        </div>
        {readScreen ? (
          <ImeiScreenReader onSelect={value => { setOpen(false); onScan(value) }} />
        ) : (
          <>
            <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black">
              <video ref={cameraVideoRef} autoPlay muted playsInline aria-label="Live barcode camera"
                className="absolute inset-0 h-full w-full object-cover" />
            </div>
            <p className={cameraScanError ? 'mt-3 text-sm text-red-600' : 'mt-3 text-sm'}
              role={cameraScanError ? 'alert' : 'status'}>
              {cameraScanError || cameraScanStatus}
            </p>
          </>
        )}
      </Modal>
    </>
  )
}

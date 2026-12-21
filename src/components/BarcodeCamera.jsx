import { useEffect, useRef, useState } from 'react'
import { Camera, RotateCw } from 'lucide-react'
import Button from './ui/Button'
import Modal from './ui/Modal'
import ImeiScreenReader from './ImeiScreenReader'

export default function BarcodeCamera({ onScan, imeiField }) {
  const cameraVideoRef = useRef(null)
  const [turns, setTurns] = useState(0)
  const rotation = useRef(0)
  const sideways = turns % 2 === 1
  function rotateTo(value) {
    rotation.current = value
    setTurns(value)
  }
  const onScanRef = useRef(onScan)
  const [open, setOpen] = useState(false)
  const [readScreen, setReadScreen] = useState(false)
  const [cameraScanStatus, setCameraScanStatus] = useState('')
  const [cameraScanError, setCameraScanError] = useState('')

  useEffect(() => { onScanRef.current = onScan }, [onScan])

  useEffect(() => {
    if (!open || readScreen) return undefined

    let cancelled = false
    let timer
    let stream
    const stop = () => stream?.getTracks().forEach(track => track.stop())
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

        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          }
        })
        if (cancelled) return stop()
        videoElement.srcObject = stream
        await videoElement.play()
        if (cancelled) return

        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        function scan() {
          if (cancelled) return
          const { videoWidth: w, videoHeight: h } = videoElement
          if (w && h && videoElement.readyState >= 2 && !document.hidden) {
            // Decode only the centered 16:9 area visible after rotating the preview.
            const angle = rotation.current
            const swapped = angle % 2 === 1
            const width = Math.min(swapped ? h : w, (swapped ? w : h) * 16 / 9)
            const height = width * 9 / 16
            if (canvas.width !== Math.round(width) || canvas.height !== Math.round(height)) {
              canvas.width = Math.round(width)
              canvas.height = Math.round(height)
            }
            ctx.setTransform(1, 0, 0, 1, canvas.width / 2, canvas.height / 2)
            ctx.rotate(angle * Math.PI / 2)
            ctx.drawImage(videoElement, -w / 2, -h / 2)
            let value
            try {
              value = reader.decodeFromCanvas(canvas).getText().trim()
            } catch {
              // A frame without a readable barcode is normal during scanning.
            }
            if (value && (!imeiField || /^\d{15}$/.test(value))) {
              setOpen(false)
              onScanRef.current(value)
              return
            }
            if (value) setCameraScanStatus('Scan one 15-digit IMEI barcode. Other barcodes are ignored.')
          }
          timer = setTimeout(scan, 250)
        }
        setCameraScanStatus('Scanning… keep the IMEI barcode inside the frame.')
        scan()
      } catch (error) {
        stop()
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
      clearTimeout(timer)
      stop()
      if (videoElement) videoElement.srcObject = null
    }
  }, [open, imeiField, readScreen])

  return (
    <>
      <Button aria-label={imeiField ? 'Scan ' + imeiField + ' with camera' : 'Scan barcode with camera'}
        className="shrink-0" onClick={() => { rotateTo(0); setReadScreen(false); setOpen(true) }}>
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
                className="absolute left-1/2 top-1/2 max-w-none object-cover"
                style={{
                  width: sideways ? '56.25%' : '100%',
                  height: sideways ? '177.777778%' : '100%',
                  transform: `translate(-50%, -50%) rotate(${turns * 90}deg)`
                }} />
            </div>
            <Button block className="mt-3" disabled={Boolean(cameraScanError)}
              onClick={() => rotateTo((turns + 1) % 4)}>
              <RotateCw size={18} aria-hidden="true" /> Rotate view
            </Button>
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

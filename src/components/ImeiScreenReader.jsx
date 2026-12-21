import { useEffect, useRef, useState } from 'react'
import Button from './ui/Button'

export default function ImeiScreenReader({ onSelect }) {
  const videoRef = useRef(null)
  const reading = useRef(null)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('Starting camera…')
  const [numbers, setNumbers] = useState([])

  useEffect(() => {
    const video = videoRef.current
    let closed = false
    let stream
    const stop = () => stream?.getTracks().forEach(track => track.stop())
    async function start() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
        })
        if (closed) return stop()
        video.srcObject = stream
        await video.play()
        if (closed) return
        setReady(true)
        setMessage('Fit the full IMEI inside the frame. Hold steady until the digits are sharp.')
      } catch {
        stop()
        if (!closed) setMessage('Camera unavailable. Allow camera access over HTTPS or enter the IMEI manually.')
      }
    }
    start()
    return () => {
      closed = true
      reading.current?.abort()
      stop()
      video.srcObject = null
    }
  }, [])

  async function capture() {
    if (reading.current) return
    const video = videoRef.current
    const { videoWidth: w, videoHeight: h } = video
    if (!w || !h) return setMessage('Wait for a clear camera image and try again.')
    const controller = new AbortController()
    reading.current = controller
    setBusy(true)
    setNumbers([])
    setMessage('Reading on this device… The first scan may take a moment.')
    try {
      // Match the centered object-cover preview exactly, including portrait cameras.
      const width = Math.min(w, h * 3)
      const height = width / 3
      const canvas = document.createElement('canvas')
      canvas.width = Math.min(1800, Math.max(1200, width))
      canvas.height = canvas.width / 3
      const ctx = canvas.getContext('2d')
      ctx.drawImage(video, (w - width) / 2, (h - height) / 2, width, height, 0, 0, canvas.width, canvas.height)
      const { recognizeImeis } = await import('../utils/recognizeImeis')
      if (controller.signal.aborted) return
      const values = await recognizeImeis(canvas, controller.signal)
      if (controller.signal.aborted) return
      setNumbers(values)
      setMessage(values.length
        ? 'Compare with the phone screen. Tap the matching IMEI to use it.'
        : 'No valid IMEI found. Move closer, reduce glare and try one line at a time.')
    } catch {
      if (!controller.signal.aborted) setMessage('Could not read the screen. Check your connection and retry, or enter the IMEI manually.')
    } finally {
      reading.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return (
    <div className="grid gap-3">
      <video ref={videoRef} autoPlay muted playsInline aria-label="IMEI number preview"
        className="aspect-[3/1] w-full rounded-xl bg-black object-cover" />
      <p role="status" className="text-sm">{message}</p>
      {numbers.map(value => (
        <Button key={value} variant="primary" onClick={() => onSelect(value)}>
          Use <span className="font-mono tracking-wide">{value}</span>
        </Button>
      ))}
      <Button variant={numbers.length ? 'secondary' : 'primary'} disabled={!ready || busy} onClick={capture}>
        {busy ? 'Reading…' : numbers.length ? 'Scan again' : 'Read IMEI'}
      </Button>
    </div>
  )
}

import { useEffect, useRef, useState } from 'react'
import Button from './ui/Button'
import { RotateCw } from 'lucide-react'

export default function ImeiScreenReader({ onSelect }) {
  const videoRef = useRef(null)
  const reading = useRef(null)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('Starting camera…')
  const [numbers, setNumbers] = useState([])
  const [turns, setTurns] = useState(0)
  const sideways = turns % 2 === 1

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
        setMessage('Line up all 15 digits from left to right. Rotate the view if the text is sideways.')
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
      const width = Math.min(w, h * (sideways ? 1 / 3 : 3))
      const height = width * (sideways ? 3 : 1 / 3)
      const canvas = document.createElement('canvas')
      canvas.width = Math.min(1800, Math.max(1200, sideways ? height : width))
      canvas.height = canvas.width / 3
      const ctx = canvas.getContext('2d')
      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.rotate(turns * Math.PI / 2)
      const targetWidth = sideways ? canvas.height : canvas.width
      const targetHeight = sideways ? canvas.width : canvas.height
      ctx.drawImage(video, (w - width) / 2, (h - height) / 2, width, height,
        -targetWidth / 2, -targetHeight / 2, targetWidth, targetHeight)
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
    <div className="grid min-w-0 grid-cols-1 gap-3">
      <div className="relative aspect-[3/1] w-full overflow-hidden rounded-xl bg-black">
        <video ref={videoRef} autoPlay muted playsInline aria-label="IMEI number preview"
          className="absolute left-1/2 top-1/2 max-w-none object-cover"
          style={{
            width: sideways ? '33.333333%' : '100%',
            height: sideways ? '300%' : '100%',
            transform: `translate(-50%, -50%) rotate(${turns * 90}deg)`
          }} />
      </div>
      <Button disabled={!ready || busy} onClick={() => setTurns(value => (value + 1) % 4)}>
        <RotateCw size={18} aria-hidden="true" /> Rotate view
      </Button>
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

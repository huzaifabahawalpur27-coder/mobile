import { useEffect, useRef, useState } from 'react'
import Button from './ui/Button'
import { RotateCw } from 'lucide-react'

export default function ImeiScreenReader({ onSelect }) {
  const videoRef = useRef(null)
  const [ready, setReady] = useState(false)
  const [paused, setPaused] = useState(false)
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
      } catch {
        stop()
        if (!closed) setMessage('Camera unavailable. Allow camera access over HTTPS or enter the IMEI manually.')
      }
    }
    start()
    return () => {
      closed = true
      stop()
      video.srcObject = null
    }
  }, [])

  useEffect(() => {
    if (!ready || paused) return
    const controller = new AbortController()
    const { signal } = controller
    const video = videoRef.current
    const canvas = document.createElement('canvas')
    function getFrame() {
      const { videoWidth: w, videoHeight: h } = video
      if (!w || !h || video.readyState < 2 || document.hidden) return null
      // Match the centered object-cover preview exactly, including portrait cameras.
      const width = Math.min(w, h * (sideways ? 1 / 3 : 3))
      const height = width * (sideways ? 3 : 1 / 3)
      canvas.width = Math.min(1800, Math.max(1200, sideways ? height : width))
      canvas.height = canvas.width / 3
      const ctx = canvas.getContext('2d')
      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.rotate(turns * Math.PI / 2)
      const targetWidth = sideways ? canvas.height : canvas.width
      const targetHeight = sideways ? canvas.width : canvas.height
      ctx.drawImage(video, (w - width) / 2, (h - height) / 2, width, height,
        -targetWidth / 2, -targetHeight / 2, targetWidth, targetHeight)
      return canvas
    }

    async function scan() {
      setMessage('Scanning automatically… Hold all 15 digits steady in the frame.')
      try {
        const { scanImeis } = await import('../utils/recognizeImeis')
        if (signal.aborted) return
        const values = await scanImeis(getFrame, signal)
        if (signal.aborted) return
        setNumbers(values)
        setMessage('Compare with the phone screen. Tap the matching IMEI to use it.')
      } catch {
        if (signal.aborted) return
        setMessage('Scan stopped. Reduce glare, move closer and scan again, or enter the IMEI manually.')
      }
      setPaused(true)
    }
    scan()
    return () => controller.abort()
  }, [ready, paused, sideways, turns])

  function restart() {
    setNumbers([])
    setPaused(false)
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
      <Button disabled={!ready} onClick={() => { restart(); setTurns(value => (value + 1) % 4) }}>
        <RotateCw size={18} aria-hidden="true" /> Rotate view
      </Button>
      <p role="status" className="text-sm">{message}</p>
      {numbers.map(value => (
        <Button key={value} variant="primary" onClick={() => onSelect(value)}>
          Use <span className="font-mono tracking-wide">{value}</span>
        </Button>
      ))}
      {paused && <Button onClick={restart}>Scan again</Button>}
    </div>
  )
}

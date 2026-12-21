import { createWorker, OEM, PSM } from 'tesseract.js'
import workerPath from 'tesseract.js/dist/worker.min.js?url'
import corePath from 'tesseract.js-core/tesseract-core-lstm.wasm.js?url'
import modelPath from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url'
import { readImeis } from './readImeis'

// Reuse one worker across frames. Never queue a second image while OCR is running.
export async function scanImeis(getFrame, signal) {
  let worker
  let timeout
  let retry
  let stopped = false
  const run = async () => {
    worker = await createWorker('eng', OEM.LSTM_ONLY, {
      workerPath, corePath, workerBlobURL: false,
      langPath: new URL('.', new URL(modelPath, location.href)).href,
      cacheMethod: 'none',
    })
    if (stopped) return worker.terminate()
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK })
    while (!stopped) {
      const frame = getFrame()
      if (frame) {
        const { data } = await worker.recognize(frame)
        if (stopped) return []
        const values = readImeis(data.text)
        if (values.length) return values
      }
      await new Promise(resolve => { retry = setTimeout(resolve, 450) })
    }
    return []
  }
  let cancel
  try {
    const deadline = new Promise((resolve, reject) => {
      cancel = () => resolve([])
      signal.addEventListener('abort', cancel, { once: true })
      timeout = setTimeout(() => reject(new Error('Scan timed out')), 60000)
    })
    return await Promise.race([run(), deadline])
  } finally {
    stopped = true
    clearTimeout(timeout)
    clearTimeout(retry)
    signal.removeEventListener('abort', cancel)
    await worker?.terminate()
  }
}

import { createWorker, OEM, PSM } from 'tesseract.js'
import workerPath from 'tesseract.js/dist/worker.min.js?url'
import corePath from 'tesseract.js-core/tesseract-core-lstm.wasm.js?url'
import modelPath from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url'
import { readImeis } from './readImeis'

export async function recognizeImeis(canvas, signal) {
  let worker
  let timeout
  try {
    const task = async () => {
      worker = await createWorker('eng', OEM.LSTM_ONLY, {
        workerPath, corePath, workerBlobURL: false,
        langPath: new URL('.', new URL(modelPath, location.href)).href,
        cacheMethod: 'none',
      })
      if (signal.aborted || !timeout) {
        await worker.terminate()
        return []
      }
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK })
      const { data } = await worker.recognize(canvas)
      return readImeis(data.text)
    }
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Reading timed out')), 45000)
      signal.addEventListener('abort', () => reject(new Error('Closed')), { once: true })
    })
    return await Promise.race([task(), deadline])
  } finally {
    clearTimeout(timeout)
    timeout = null
    await worker?.terminate()
  }
}

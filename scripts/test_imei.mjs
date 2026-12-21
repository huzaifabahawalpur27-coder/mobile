import assert from 'node:assert/strict'
import { readImeis } from '../src/utils/readImeis.js'

const a = '490154203237518'
const b = '356938035643809'
assert.deepEqual(readImeis('IMEI 1: 49 015420 323751 8\nIMEI2: 356938035643809'), [a, b])
assert.deepEqual(readImeis(a + '\n' + a), [a])
assert.deepEqual(readImeis('490154203237519\n000000000000000\n12345678901234\n1' + a), [])
assert.deepEqual(readImeis('IMEI: 49-015420-323751-8'), [a])
assert.deepEqual(readImeis(a + '/23'), [a])
assert.deepEqual(readImeis('IMEI 1 49 015420 323751 8 / 23\nIMEI 2: ' + b + '／00'), [a, b])
assert.deepEqual(readImeis(a + '/23\n' + a), [a])
assert.deepEqual(readImeis(a + '23\n' + a + '/2\n' + a + '/234\n490154203237519/23'), [])
console.log('IMEI recognition checks passed')

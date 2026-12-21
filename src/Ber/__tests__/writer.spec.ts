import { Writer } from '../Writer'
import { BERDataTypes } from '../BERDataTypes'

describe('BER', () => {
	describe('Writer', () => {
		test('Real', () => {
			const w = new Writer()
			w.writeReal(8.32, BERDataTypes.REAL)

			// 0x0428f5c28f5c29 * 2^-47
			const expected = Buffer.from([0x09, 0x09, 0x80, 0xd1, 0x04, 0x28, 0xf5, 0xc2, 0x8f, 0x5c, 0x29])
			expect(w.buffer).toEqual(expected)
		})
		test.each([
			[2.5, [0x80, 0xff, 0x05]], // 5 * 2^-1
			[-2.5, [0xc0, 0xff, 0x05]],
			[10, [0x80, 0x01, 0x05]], // 5 * 2^1
			[1, [0x80, 0x00, 0x01]],
			[0.5, [0x80, 0xff, 0x01]],
			[65473, [0x80, 0x00, 0xff, 0xc1]], // the significand is unsigned: no leading 0xff is dropped
			[2 ** 200, [0x81, 0x00, 0xc8, 0x01]], // a two-byte exponent
		])('Real %p follows X.690', (value, contents) => {
			const w = new Writer()
			w.writeReal(value, BERDataTypes.REAL)

			const bytes = contents
			expect(w.buffer).toEqual(Buffer.from([0x09, bytes.length, ...bytes]))
		})
	})
})

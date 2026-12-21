import { Writer } from '../Writer'
import { BERDataTypes } from '../BERDataTypes'
import { Reader } from '../Reader'

describe('BER Reader.readReal', () => {
	// Regression for the infinite-loop DoS: a non-canonical REAL with an explicit
	// all-zero significand must short-circuit to 0 rather than spin the
	// normalisation loops forever. Tight timeout so a regression fails fast.
	test('zero-significand REAL returns 0 quickly', () => {
		// 09 (REAL tag) 03 (length) 00 (preamble) 00 (exponent) 00 (significand)
		const buf = Buffer.from([BERDataTypes.REAL, 0x03, 0x00, 0x00, 0x00])

		const r = new Reader(buf)
		expect(r.readReal()).toEqual(0)
	}, 2000)

	test('zero-significand REAL via readValue returns 0 quickly', () => {
		const buf = Buffer.from([BERDataTypes.REAL, 0x03, 0x00, 0x00, 0x00])

		const r = new Reader(buf)
		expect(r.readValue().value).toEqual(0)
	}, 2000)

	test('normal REAL values still decode', () => {
		for (const value of [8.32, -8.32, 1, -1, 1234.5, 0.0001, 2.5, 2 ** 200, 1e300, -1e-300, 5e-324, Number.MAX_VALUE]) {
			const w = new Writer()
			w.writeReal(value, BERDataTypes.REAL)

			const r = new Reader(w.buffer)
			expect(r.readReal()).toEqual(value)
		}
	})

	test.each([
		[[0x80, 0xff, 0x05], 2.5], // 5 * 2^-1
		[[0x80, 0x01, 0x05], 10], // 5 * 2^1
		[[0xc0, 0xff, 0x05], -2.5],
		[[0x80, 0x00, 0x00, 0x14], 20], // a significand with trailing zero bits
		[[0x84, 0x00, 0x05], 10], // scale factor F = 1
		[[0x90, 0x01, 0x01], 8], // base 8
		[[0xa0, 0x01, 0x01], 16], // base 16
		[[0x81, 0x00, 0xc8, 0x01], 2 ** 200], // a two-byte exponent
		[[0x83, 0x01, 0xff, 0x05], 2.5], // the exponent's length in the next byte
		[[0x43], -0],
	])('decodes X.690 REAL %p', (contents, value) => {
		const r = new Reader(Buffer.from([BERDataTypes.REAL, contents.length, ...contents]))
		expect(r.readReal()).toEqual(value)
	})

	test('an empty REAL is zero', () => {
		expect(new Reader(Buffer.from([BERDataTypes.REAL, 0x00])).readReal()).toEqual(0)
	})

	test('an incomplete REAL is rejected', () => {
		// the length says 3 bytes, but only 1 follows
		expect(() => new Reader(Buffer.from([BERDataTypes.REAL, 0x03, 0x80])).readReal()).toThrow(/incomplete/)
		expect(() => new Reader(Buffer.from([BERDataTypes.REAL, 0x03, 0x80])).readValue()).toThrow(/incomplete/)
	})
})

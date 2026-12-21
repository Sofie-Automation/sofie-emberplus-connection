import { Reader } from '../ASN1/ber/reader'
import { ASN1Error, UnimplementedEmberTypeError } from '../Errors'
import { BERDataTypes } from './BERDataTypes'
import { UNIVERSAL } from './functions'
import { EmberTypedValue } from '../types/types'
import { ParameterType } from '../model/Parameter'

export { ExtendedReader as Reader }

class ExtendedReader extends Reader {
	constructor(data: Buffer) {
		super(data)
	}

	// This is bad. No need to create a new reader for every tag!
	// getSequence(tag: number): ExtendedReader {
	// 	const buf = this.readString(tag, true)
	// 	return new ExtendedReader(buf)
	// }

	readValue(): EmberTypedValue {
		const tag = this.peek()
		if (!tag) {
			throw new Error('No tag available')
		}

		switch (tag) {
			case BERDataTypes.STRING:
				return { type: ParameterType.String, value: this.readString(BERDataTypes.STRING) }
			case BERDataTypes.INTEGER:
				return { type: ParameterType.Integer, value: this.readInt() }
			case BERDataTypes.REAL:
				return { type: ParameterType.Real, value: this.readReal() }
			case BERDataTypes.BOOLEAN:
				return { type: ParameterType.Boolean, value: this.readBoolean() }
			case BERDataTypes.OCTETSTRING:
				return { type: ParameterType.Octets, value: this.readStringAsBuffer(UNIVERSAL(4)) }
			case BERDataTypes.RELATIVE_OID:
				return { type: ParameterType.String, value: this.readOID(BERDataTypes.RELATIVE_OID) }
			case BERDataTypes.NULL: // Note: No readNull in BER library but writer writes 2 bytes
				this.readByte(false) // Read past - ASN1.NULL tag 0x05
				this.readByte(false) // and - 0x00 length
				return { type: ParameterType.Null, value: null }
			default:
				throw new UnimplementedEmberTypeError(tag)
		}
	}

	readReal(tag?: number): number | null {
		if (tag !== null) {
			tag = UNIVERSAL(9)
		}

		const b = this.peek()
		if (b === null) {
			return null
		}

		const buf = this.readStringAsBuffer(b)
		if (buf === null) {
			// The value runs past the end of the data. Not the same as an empty value, which is zero.
			throw new ASN1Error('Invalid ASN.1; REAL value is incomplete')
		}
		if (buf.length === 0) {
			return 0
		}

		const preamble = buf.readUInt8(0)
		let o = 1

		if (buf.length === 1) {
			switch (preamble) {
				case 0x40:
					return Infinity
				case 0x41:
					return -Infinity
				case 0x42:
					return NaN
				case 0x43:
					return -0
			}
		}

		// X.690 8.5.7: the value is sign * N * 2^F * base^E, with N an unsigned integer
		const sign = preamble & 0x40 ? -1 : 1
		const baseBits = [1, 3, 4][(preamble >> 4) & 3] // base 2, 8 or 16
		if (baseBits === undefined) {
			throw new ASN1Error('Invalid ASN.1; reserved REAL base')
		}
		const scale = (preamble >> 2) & 3

		let exponentLength = 1 + (preamble & 3)
		if ((preamble & 3) === 3) {
			// the exponent's length is in the next byte
			if (buf.length - o < 1) {
				throw new ASN1Error('Invalid ASN.1; not enough length to contain exponent')
			}
			exponentLength = buf.readUInt8(o++)
		}
		if (exponentLength < 1 || exponentLength > 4) {
			throw new ASN1Error('Invalid ASN.1; unsupported REAL exponent length ' + exponentLength)
		}
		if (buf.length - o < exponentLength) {
			throw new ASN1Error('Invalid ASN.1; not enough length to contain exponent')
		}

		let exponent = buf.readUInt8(o) & 0x80 ? -1 : 0
		for (let i = 0; i < exponentLength; i++) {
			exponent = (exponent << 8) | buf.readUInt8(o++)
		}

		let significand = 0
		while (o < buf.length) {
			significand = significand * 256 + buf.readUInt8(o++)
		}

		// A zero significand represents the value zero, whatever the exponent. Non-canonical / crafted REALs
		// can carry one.
		if (significand === 0) {
			return sign < 0 ? -0 : 0
		}

		return sign * scaleByPowerOfTwo(significand, exponent * baseBits + scale)
	}
}

/** Returns value * 2^power, without the power of two itself overflowing or underflowing on the way. */
function scaleByPowerOfTwo(value: number, power: number): number {
	while (power > 1023) {
		value *= 2 ** 1023
		power -= 1023
		if (!isFinite(value)) return value
	}
	while (power < -1022) {
		value *= 2 ** -1022
		power += 1022
		if (value === 0) return value
	}
	return value * 2 ** power
}

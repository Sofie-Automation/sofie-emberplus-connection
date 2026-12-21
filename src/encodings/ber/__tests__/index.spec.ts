/* eslint-disable jest/expect-expect */
import { InvocationResultImpl } from '../../../model/InvocationResult'
import { ParameterType } from '../../../model/Parameter'
import { Root, RootType, RootElement, Collection } from '../../../types/types'
import { berEncode, berDecode } from '..'
import { QualifiedElement, QualifiedElementImpl, NumberedTreeNodeImpl } from '../../../model/Tree'
import { Matrix } from '../../../model/Matrix'
import { EmberNodeImpl } from '../../../model/EmberNode'
import { guarded } from '../decoder/DecodeResult'
import * as Ber from '../../../Ber'
import { ElementType } from '../../../model/EmberElement'
import { ConnectionImpl, ConnectionOperation } from '../../../model/Connection'
import { RootBERID } from '../constants'
import { decodeConnection } from '../decoder/Connection'

describe('encoders/Ber/index', () => {
	function roundTrip(res: Root, type: RootType): void {
		const encoded = berEncode(res, type)
		const decoded = guarded(berDecode(encoded))

		expect(decoded).toEqual(res)
	}
	test('InvocationResult', () => {
		const res = new InvocationResultImpl(64, true, [{ value: 6, type: ParameterType.Integer }])

		roundTrip(res, RootType.InvocationResult)
	})
	test('Qualified node', () => {
		const res = { 0: new QualifiedElementImpl('2.3.1', new EmberNodeImpl('Test node')) }
		roundTrip(res, RootType.Elements)
	})
	test('Numbered node', () => {
		const res = { 0: new NumberedTreeNodeImpl(0, new EmberNodeImpl('Test node')) }
		roundTrip(res, RootType.Elements)
	})
	test('Numbered tree', () => {
		const res = {
			0: new NumberedTreeNodeImpl(0, new EmberNodeImpl('Test node'), {
				0: new NumberedTreeNodeImpl(0, new EmberNodeImpl('Test node 1')),
			}),
		}
		if (!res[0].children) {
			throw new Error(`Tree must have children`)
		}
		res[0].children[0].parent = res[0]
		roundTrip(res, RootType.Elements)
	})
	test('Qualified tree', () => {
		const res = {
			0: new QualifiedElementImpl('2.3.1', new EmberNodeImpl('Test node'), {
				0: new NumberedTreeNodeImpl(0, new EmberNodeImpl('Node A'), {}),
			}),
		}
		if (!res[0].children) {
			throw new Error(`Tree must have children`)
		}
		res[0].children[0].parent = res[0]
		roundTrip(res, RootType.Elements)
	})
	// A connect request as the specification's examples, Lawo's libember and Ember+ Viewer send it: a QualifiedMatrix
	// with a path and a connection but no contents, which the Glow DTD makes optional
	test('Qualified matrix with only connections', () => {
		const matrix = (contents: Partial<Matrix>) =>
			new QualifiedElementImpl<Matrix>('1.1', {
				type: ElementType.Matrix,
				connections: { 2: new ConnectionImpl(2, [3], ConnectionOperation.Connect) },
				...contents,
			} as Matrix)

		expect(berEncode({ 0: matrix({}) }, RootType.Elements).toString('hex')).toBe(
			'60236b21a01f711da0040d020101a5153013a011700fa003020102a1030d0103a203020101'
		)
		// anything that belongs in the contents still writes them
		roundTrip({ 0: matrix({ identifier: 'matrix' }) }, RootType.Elements)
	})
	test('Unknown root', () => {
		const testBuffer = Buffer.from([Ber.APPLICATION(30)])
		const decoded = berDecode(testBuffer)

		expect(decoded.value).toHaveLength(1)
		expect((decoded.value as Collection<RootElement>)[0].contents.type).toBe(ElementType.Node)
		expect(decoded.errors).toHaveLength(1)
		expect(decoded.errors?.toString()).toMatch(/Unexpected BER application tag '126'/)
	})
	test('Unknown root elements', () => {
		const testBuffer = Buffer.from([RootBERID, 1, Ber.APPLICATION(31)])
		const decoded = berDecode(testBuffer)

		expect(decoded.value).toHaveLength(1)
		expect((decoded.value as Collection<RootElement>)[0].contents.type).toBe(ElementType.Node)
		expect(decoded.errors).toHaveLength(1)
		expect(decoded.errors?.toString()).toMatch(/Unexpected BER application tag '127'/)
	})
	// A connection report captured from a test device: a QualifiedMatrix with a path and connections but no
	// contents, which the Glow DTD makes optional
	test('Qualified matrix without contents', () => {
		const report = Buffer.from(
			'60806b80a0807180a0050d03000502a5803080a0807080a00302010aa1040d02812ca30302010100000000000000000000000000000000',
			'hex'
		)
		const decoded = guarded(berDecode(report)) as Collection<RootElement>
		const matrix = decoded[0] as QualifiedElement<Matrix>

		expect(matrix.path).toBe('0.5.2')
		expect(matrix.contents.type).toBe(ElementType.Matrix)
		expect(matrix.contents.connections?.[10]).toMatchObject({ target: 10, sources: [172] })
	})
	describe('incomplete data is rejected', () => {
		test('a collection without end-of-contents', () => {
			expect(() => berDecode(Buffer.from([0x60, 0x02, 0x6b, 0x80]))).toThrow(/end-of-contents/)
		})
		test('an incomplete REAL in a stream entry', () => {
			expect(() => berDecode(Buffer.from('600b6609a0076505a103090380', 'hex'))).toThrow(/REAL value is incomplete/)
		}, 2000)
		test('incomplete connection sources', () => {
			const reader = new Ber.Reader(Buffer.from('7005a1030d0380', 'hex'))
			expect(() => decodeConnection(reader)).toThrow(/sources are incomplete/)
		}, 2000)
		test('empty connection sources are no sources', () => {
			const reader = new Ber.Reader(Buffer.from('7009a003020101a1020d00', 'hex'))
			expect(guarded(decodeConnection(reader))).toMatchObject({ target: 1, sources: [] })
		})
	})
})

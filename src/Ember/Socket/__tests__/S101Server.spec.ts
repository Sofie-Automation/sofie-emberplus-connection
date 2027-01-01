import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// Import the package barrel first: S101Socket has a circular dependency on it
// (for berDecode), so loading it directly first leaves the class undefined.
import '../../../index.js'

import { AddressInfo, connect, Socket } from 'node:net'

import { EmberServer } from '../../Server/index.js'
import { S101AcceptConnection, S101ConnectionInfo, S101Server } from '../S101Server.js'
import S101Socket from '../S101Socket.js'

function listeningPort(server: S101Server): number {
	return (server.server?.address() as AddressInfo).port
}

/** Connect to the server, resolving once the connection is closed by the server or has stayed open briefly */
async function connectAndWait(
	port: number
): Promise<{ closedByServer: boolean; socket: Socket; localPort: number | undefined }> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1')
		// Recorded on connect, as it is cleared once the socket closes
		let localPort: number | undefined
		socket.on('connect', () => (localPort = socket.localPort))
		const timer = setTimeout(() => resolve({ closedByServer: false, socket, localPort }), 200)
		socket.on('error', (e) => {
			// A refused connection can show as a reset rather than a clean close
			if ((e as NodeJS.ErrnoException).code === 'ECONNRESET') return
			clearTimeout(timer)
			reject(e)
		})
		socket.on('close', () => {
			clearTimeout(timer)
			resolve({ closedByServer: true, socket, localPort })
		})
	})
}

describe('S101Server acceptConnection', () => {
	let server: S101Server | undefined
	const openSockets: Socket[] = []

	async function startServer(acceptConnection: S101AcceptConnection): Promise<S101Server> {
		server = new S101Server(0, '127.0.0.1', acceptConnection)
		await server.listen()
		return server
	}

	afterEach(() => {
		for (const s of openSockets.splice(0)) s.destroy()
		server?.discard()
		server = undefined
	})

	test('emits an accepted connection, with its peer', async () => {
		const server = await startServer(() => true)
		const clients: S101Socket[] = []
		server.on('connection', (c) => clients.push(c))

		const result = await connectAndWait(listeningPort(server))
		openSockets.push(result.socket)

		expect(result.closedByServer).toBe(false)
		expect(clients).toHaveLength(1)
		expect(clients[0].remoteAddress).toMatch(/127\.0\.0\.1$/)
		expect(clients[0].remotePort).toBe(result.localPort)
	})

	test('passes the peer and closes a refused connection without emitting it', async () => {
		const seen: S101ConnectionInfo[] = []
		const server = await startServer((info) => {
			seen.push(info)
			return false
		})
		const connection = vi.fn()
		server.on('connection', connection)

		const result = await connectAndWait(listeningPort(server))

		expect(result.closedByServer).toBe(true)
		expect(connection).not.toHaveBeenCalled()
		expect(seen).toHaveLength(1)
		expect(seen[0].remoteAddress).toMatch(/127\.0\.0\.1$/)
		expect(seen[0].remotePort).toBe(result.localPort)
		expect(seen[0].remoteFamily).toMatch(/IPv[46]/)
	})
})

describe('EmberServer acceptConnection', () => {
	let server: EmberServer
	const openSockets: Socket[] = []

	beforeEach(async () => {
		server = new EmberServer(0, '127.0.0.1')
		await server.init({})
	})

	afterEach(() => {
		for (const s of openSockets.splice(0)) s.destroy()
		server.discard()
	})

	function port(): number {
		return listeningPort(server['_server'])
	}

	test('tracks accepted clients, and refuses the rest', async () => {
		let allow = true
		server.acceptConnection = () => allow

		const accepted = await connectAndWait(port())
		openSockets.push(accepted.socket)
		expect(accepted.closedByServer).toBe(false)
		expect(server.clients.size).toBe(1)

		allow = false
		const refused = await connectAndWait(port())
		expect(refused.closedByServer).toBe(true)
		expect(server.clients.size).toBe(1)
	})

	test('an accepted client can be closed later, by address', async () => {
		const result = await connectAndWait(port())
		openSockets.push(result.socket)
		expect(server.clients.size).toBe(1)

		const peerClosed = new Promise<void>((resolve) => result.socket.on('close', () => resolve()))
		const [client] = server.clients
		const serverClosed = new Promise<void>((resolve) => client.on('disconnected', () => resolve()))
		for (const c of server.clients) {
			if (c.remoteAddress?.endsWith('127.0.0.1')) c.destroy()
		}
		await Promise.all([peerClosed, serverClosed])

		expect(server.clients.size).toBe(0)
	})

	test('nothing more is read from a destroyed client', async () => {
		const result = await connectAndWait(port())
		openSockets.push(result.socket)
		const [client] = server.clients
		const dataIn = vi.spyOn(client['codec'], 'dataIn')

		client.destroy()
		result.socket.write(Buffer.from([0xfe, 0x00, 0x0e, 0x00, 0x01, 0xff]))
		await new Promise((resolve) => setTimeout(resolve, 100))

		expect(dataIn).not.toHaveBeenCalled()
		expect(server.clients.size).toBe(0)
	})

	test('refuses the connection and emits the error when the callback throws', async () => {
		server.acceptConnection = () => {
			throw new Error('boom')
		}
		const errors: Error[] = []
		server.on('error', (e) => errors.push(e))

		const result = await connectAndWait(port())

		expect(result.closedByServer).toBe(true)
		expect(server.clients.size).toBe(0)
		expect(errors.map((e) => e.message)).toEqual(['boom'])
	})

	test('refuses the connection when the callback throws something that is not stringifiable', async () => {
		server.acceptConnection = () => {
			throw Object.create(null)
		}
		const errors: Error[] = []
		server.on('error', (e) => errors.push(e))

		const result = await connectAndWait(port())

		expect(result.closedByServer).toBe(true)
		expect(server.clients.size).toBe(0)
		expect(errors).toHaveLength(1)
	})
})

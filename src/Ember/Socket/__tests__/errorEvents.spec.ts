import { once } from 'node:events'
import net, { AddressInfo } from 'node:net'

import { afterEach, describe, expect, test, vi } from 'vitest'

import { EmberClient, EmberServer } from '../../../index.js'
import { S101Server } from '../S101Server.js'
import S101Socket from '../S101Socket.js'

const internals = (obj: EmberClient | EmberServer) => obj as any

describe('error events without a listener', () => {
	const cleanup: Array<() => void> = []
	afterEach(() => {
		for (const fn of cleanup.splice(0)) fn()
	})

	async function listenOnFreePort(): Promise<number> {
		const server = net.createServer()
		cleanup.push(() => server.close())
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		return (server.address() as AddressInfo).port
	}

	test('EmberServer.init() rejects when the port is in use', async () => {
		const server = new EmberServer(await listenOnFreePort(), '127.0.0.1')
		const onError = vi.fn()
		server.on('error', onError)

		await expect(server.init({})).rejects.toMatchObject({ code: 'EADDRINUSE' })
		expect(onError).not.toHaveBeenCalled()
	})

	test('EmberServer forwards errors raised once listening', async () => {
		const server = new EmberServer(0, '127.0.0.1')
		cleanup.push(() => server.discard())
		const onError = vi.fn()
		server.on('error', onError)
		await server.init({})

		const error = new Error('test')
		const s101Server: S101Server = internals(server)._server
		s101Server.server?.emit('error', error)
		expect(onError).toHaveBeenCalledExactlyOnceWith(error)
	})

	test('a client socket error after EmberServer.discard() does not throw', async () => {
		const server = new EmberServer(0, '127.0.0.1')
		await server.init({})
		const s101Server: S101Server = internals(server)._server

		const connected = once(s101Server, 'connection')
		const peer = net.connect((s101Server.server?.address() as AddressInfo).port, '127.0.0.1')
		cleanup.push(() => peer.destroy())
		const [client] = (await connected) as [S101Socket]

		server.discard()
		expect(() => client.emit('error', new Error('test'))).not.toThrow()
	})

	test('a socket error after EmberClient.discard() does not throw', () => {
		const client = new EmberClient('127.0.0.1')
		const socket: S101Socket = internals(client)._client

		client.discard()
		expect(() => socket.emit('error', new Error('test'))).not.toThrow()
	})
})

import { createServer, Server, Socket } from 'net'
import { EventEmitter } from 'node:events'

import S101Socket from './S101Socket.js'

export type S101ServerEvents = {
	error: [Error]
	listening: []
	connection: [client: S101Socket]
}

/** The peer of a new incoming connection */
export interface S101ConnectionInfo {
	remoteAddress: string | undefined
	remotePort: number | undefined
	remoteFamily: string | undefined
}

/**
 * Decide whether to accept a new incoming connection. A refused connection is destroyed before anything is read from
 * it.
 */
export type S101AcceptConnection = (info: S101ConnectionInfo) => boolean

export class S101Server extends EventEmitter<S101ServerEvents> {
	port: number
	address: string | undefined
	server: Server | null
	status: string // TODO - enum

	/** Called for each new connection, before it is wrapped and emitted. Must not throw */
	private readonly _acceptConnection: S101AcceptConnection

	constructor(port: number, address: string | undefined, acceptConnection: S101AcceptConnection) {
		super()
		this.port = port
		this.address = address
		this._acceptConnection = acceptConnection
		this.server = null
		this.status = 'disconnected'
	}

	addClient(socket: Socket): void {
		const accept = this._acceptConnection({
			remoteAddress: socket.remoteAddress,
			remotePort: socket.remotePort,
			remoteFamily: socket.remoteFamily,
		})
		if (!accept) {
			socket.destroy()
			return
		}

		// Wrap the tcp socket into an S101Socket.
		const client = new S101Socket(socket)
		this.emit('connection', client)
	}

	async listen(): Promise<void> {
		return new Promise((resolve, reject) => {
			if (this.status !== 'disconnected') {
				return reject(new Error('Already listening'))
			}
			this.server = createServer((socket) => {
				this.addClient(socket)
			})
				.on('error', (e) => {
					if (this.status === 'disconnected') {
						// Failed to start, which is reported by the rejection alone
						return reject(e)
					}
					this.emit('error', e)
				})
				.on('listening', () => {
					this.emit('listening')
					this.status = 'listening'
					resolve(undefined)
				})
			this.server.listen(this.port, this.address)
		})
	}

	discard(): void {
		this.server?.close()
	}
}

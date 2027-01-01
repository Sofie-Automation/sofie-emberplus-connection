import { Socket } from 'net'
import { EventEmitter } from 'node:events'

import { DecodeResult } from '../../encodings/ber/decoder/DecodeResult.js'
import { berDecode } from '../../encodings/ber/index.js'
import { S101OversizedFrameError } from '../../Errors.js'
import { S101Codec } from '../../S101/index.js'
import { Root } from '../../types/index.js'
import { ConnectionStatus } from '../Client/ConnectionStatus.js'
import { normalizeError } from '../Lib/util.js'

export type Request = any

export type S101SocketEvents = {
	error: [Error]
	emberTree: [root: DecodeResult<Root>]
	emberStreamTree: [root: DecodeResult<Root>]
	connecting: []
	connected: []
	disconnected: []
}

export default class S101Socket extends EventEmitter<S101SocketEvents> {
	protected socket: Socket | undefined
	private readonly keepaliveInterval = 10
	private readonly keepaliveMaxResponseTime = 500
	protected keepaliveIntervalTimer: NodeJS.Timeout | undefined
	private keepaliveResponseWindowTimer: NodeJS.Timeout | null
	status: ConnectionStatus
	protected readonly codec = new S101Codec()

	constructor(socket?: Socket) {
		super()
		this.socket = socket
		this.keepaliveIntervalTimer = undefined
		this.keepaliveResponseWindowTimer = null
		this.status = this.isConnected() ? ConnectionStatus.Connected : ConnectionStatus.Disconnected

		this.codec.on('keepaliveReq', () => {
			this.sendKeepaliveResponse()
		})

		this.codec.on('keepaliveResp', () => {
			if (this.keepaliveResponseWindowTimer) {
				clearTimeout(this.keepaliveResponseWindowTimer)
				this.keepaliveResponseWindowTimer = null
			}
		})

		this.codec.on('emberPacket', (packet) => {
			try {
				const root = berDecode(packet)
				if (root != null) {
					this.emit('emberTree', root)
				}
			} catch (e) {
				this.emit('error', normalizeError(e))
			}
		})
		this.codec.on('emberStreamPacket', (packet) => {
			try {
				const root = berDecode(packet)
				if (root != null) {
					this.emit('emberStreamTree', root)
				}
			} catch (e) {
				this.emit('error', normalizeError(e))
			}
		})

		this._initSocket()
	}

	private _initSocket(): void {
		if (this.socket != null) {
			this.socket.on('data', (data) => {
				try {
					this.codec.dataIn(data)
				} catch (e) {
					this.emit('error', normalizeError(e))
					if (e instanceof S101OversizedFrameError) {
						// Abusive/broken peer - drop the connection instead of continuing to buffer.
						this.socket?.destroy()
					}
				}
			})

			this.socket.on('close', () => {
				this.status = ConnectionStatus.Disconnected
				if (this.keepaliveIntervalTimer) {
					clearInterval(this.keepaliveIntervalTimer)
					this.keepaliveIntervalTimer = undefined
				}
				if (this.keepaliveResponseWindowTimer) {
					clearTimeout(this.keepaliveResponseWindowTimer)
					this.keepaliveResponseWindowTimer = null
				}
				this.socket?.removeAllListeners()
				this.socket = undefined
				this.emit('disconnected')
			})

			this.socket.on('error', (e) => {
				this.emit('error', e)
			})
		}
	}

	/**
	 * Close the connection immediately. Unlike disconnect(), nothing more is read from the peer, even if it keeps its
	 * side open.
	 */
	destroy(): void {
		this.socket?.destroy()
	}

	/**
	 * @param {number} timeout=2
	 */
	async disconnect(timeout = 2): Promise<void> {
		if (!this.isConnected() || this.socket === undefined) {
			return Promise.resolve()
		}
		return new Promise((resolve) => {
			if (this.keepaliveIntervalTimer != null) {
				clearInterval(this.keepaliveIntervalTimer)
				this.keepaliveIntervalTimer = undefined
			}
			if (this.keepaliveResponseWindowTimer != null) {
				clearTimeout(this.keepaliveResponseWindowTimer)
				this.keepaliveResponseWindowTimer = null
			}
			if (this.socket) {
				let done = false
				const cb = () => {
					if (done) {
						return
					}
					done = true
					if (timer !== undefined) {
						clearTimeout(timer)
						timer = undefined
					}
					resolve()
				}
				let timer: NodeJS.Timeout | undefined
				if (timeout != null && !isNaN(timeout) && timeout > 0) {
					timer = setTimeout(cb, 100 * timeout)
				}
				this.socket.end(cb)
			}
			this.status = ConnectionStatus.Disconnected
		})
	}

	/**
	 *
	 */
	protected handleClose(): void {
		this.socket?.removeAllListeners()
		this.socket?.destroy()
		this.socket = undefined
		if (this.keepaliveIntervalTimer) {
			clearInterval(this.keepaliveIntervalTimer)
			this.keepaliveIntervalTimer = undefined
		}
		if (this.keepaliveResponseWindowTimer) {
			clearTimeout(this.keepaliveResponseWindowTimer)
			this.keepaliveResponseWindowTimer = null
		}
		this.status = ConnectionStatus.Disconnected
		this.emit('disconnected')
	}

	private isConnected(): boolean {
		return this.socket !== undefined && !!this.socket
	}

	/** Address of the peer, or undefined once disconnected */
	get remoteAddress(): string | undefined {
		return this.socket?.remoteAddress
	}

	/** Port of the peer, or undefined once disconnected */
	get remotePort(): number | undefined {
		return this.socket?.remotePort
	}

	sendBER(data: Buffer): boolean {
		if (this.isConnected() && this.socket) {
			try {
				const frames = this.codec.encodeBER(data)
				for (let i = 0; i < frames.length; i++) {
					this.socket.write(frames[i])
				}
				return true
			} catch {
				this.handleClose()
				return false
			}
		} else {
			return false
		}
	}

	/**
	 *
	 */
	private sendKeepaliveRequest(): void {
		if (this.isConnected() && this.socket) {
			try {
				this.socket.write(this.codec.keepAliveRequest())
				this.keepaliveResponseWindowTimer = setTimeout(() => {
					this.handleClose()
				}, this.keepaliveMaxResponseTime)
			} catch {
				this.handleClose()
			}
		}
	}

	/**
	 *
	 */
	private sendKeepaliveResponse(): void {
		if (this.isConnected() && this.socket) {
			try {
				this.socket.write(this.codec.keepAliveResponse())
			} catch {
				this.handleClose()
			}
		}
	}

	// sendBERNode(node: Root) {
	// 	if (!node) return
	// 	const ber = berEncode(node)
	// 	this.sendBER(ber)
	// }

	protected startKeepAlive(): void {
		this.keepaliveIntervalTimer = setInterval(() => {
			try {
				this.sendKeepaliveRequest()
			} catch (e) {
				this.emit('error', normalizeError(e))
			}
		}, 1000 * this.keepaliveInterval)
	}
}

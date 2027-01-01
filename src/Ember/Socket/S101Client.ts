import net from 'net'

import Debug from 'debug'

import { S101OversizedFrameError } from '../../Errors.js'
import { ConnectionStatus } from '../Client/ConnectionStatus.js'
import { normalizeError } from '../Lib/util.js'
import S101Socket from './S101Socket.js'

const debug = Debug('emberplus-connection:S101Client')

const DEFAULT_PORT = 9000
const RECONNECT_ATTEMPTS = 60
const AUTO_RECONNECT_DELAY = 5000

export default class S101Client extends S101Socket {
	address: string
	port: number
	autoConnect = false

	private _autoReconnect = true
	private _autoReconnectDelay: number = AUTO_RECONNECT_DELAY
	private _connectionAttemptTimer: NodeJS.Timeout | undefined = undefined
	private _reconnectAttempt = 0
	private _reconnectAttempts: number = RECONNECT_ATTEMPTS
	private _shouldBeConnected: boolean
	private _lastConnectionAttempt = 0

	/**
	 *
	 * @param {string} address
	 * @param {number} port=9000
	 */
	constructor(address: string, port = DEFAULT_PORT, autoConnect?: boolean) {
		super()
		this.address = address
		this.port = port

		this.autoConnect = !!autoConnect
		this._shouldBeConnected = this.autoConnect

		if (this.autoConnect) this.connect().catch(() => null) // errors are already emitted
	}

	async connect(timeout = 5): Promise<Error | void> {
		return new Promise((resolve) => {
			if (this.status !== ConnectionStatus.Disconnected) {
				// TODO - perhaps we should reconnect when addresses/ports have changed
				resolve()
				return
			}
			if (!this._lastConnectionAttempt || Date.now() - this._lastConnectionAttempt >= this._autoReconnectDelay) {
				// !_lastReconnectionAttempt means first attempt, OR > _reconnectionDelay since last attempt
				// recreates client if new attempt
				if (this.socket && this.socket.connecting) {
					this.socket.destroy()
					this.socket.removeAllListeners()
					delete this.socket
					// @todo: fire event telling it gives up!
				}

				// (re)creates client, either on first run or new attempt
				if (!this.socket) {
					this.socket = new net.Socket()
					this.socket.on('close', (hadError) => this._onClose(hadError))
					this.socket.on('connect', () => this._onConnect())
					this.socket.on('data', (data) => {
						debug('Data from Ember connection received:', {
							address: this.socket?.remoteAddress,
							port: this.socket?.remotePort,
							dataLength: data.length,
							data: data.toString('hex'),
						})
						try {
							this.codec.dataIn(data)
						} catch (e) {
							this.emit('error', normalizeError(e))
							if (e instanceof S101OversizedFrameError) {
								// Abusive/broken peer - drop the connection instead of continuing to buffer.
								this.handleClose()
							}
						}
					})
					this.socket.on('error', (error) => this._onError(error))
				}

				this.emit('connecting')
				this.status = ConnectionStatus.Disconnected
				// The timeout belongs to this attempt only: it is cleared when the attempt
				// connects or closes, and never touches a socket a later attempt is using.
				// A timeout left running for an attempt that has ended or been replaced
				// (a retry replaces a socket that is still connecting) would otherwise
				// destroy the current socket when it fires, even a live connection, and
				// remove its listeners, so the client would go on reporting "connected".
				const socket = this.socket
				const onConnect = () => {
					clearTimeout(timer)
					socket.off('close', onClose)
					resolve()
				}
				const onClose = () => {
					clearTimeout(timer)
					socket.off('connect', onConnect)
					resolve(new Error(`Could not connect to ${this.address}:${this.port}`))
				}
				const connectTimeoutListener = () => {
					socket.off('connect', onConnect)
					socket.off('close', onClose)
					if (this.socket === socket) {
						socket.destroy()
						socket.removeAllListeners()
						delete this.socket
					}
					const reason = new Error(
						`Could not connect to ${this.address}:${this.port} after a timeout of ${timeout} seconds`
					)
					resolve(reason)
					if (this._shouldBeConnected && !this._connectionAttemptTimer) this.connect().catch(() => null)
				}

				const timer = setTimeout(() => connectTimeoutListener(), timeout * 1000)
				socket.once('connect', onConnect)
				socket.once('close', onClose)
				socket.connect(this.port, this.address)
				this._shouldBeConnected = true
				this._lastConnectionAttempt = Date.now()
			}

			// sets timer to retry when needed
			if (!this._connectionAttemptTimer) {
				this._connectionAttemptTimer = setInterval(
					() => this._autoReconnectionAttempt(),
					this._autoReconnectDelay
				)
			}
		})
	}

	async disconnect(timeout?: number): Promise<void> {
		// Stop reconnecting too, connected or not: otherwise the retry interval
		// and an attempt in flight carry on (and may connect) after the client
		// has been disconnected or discarded.
		this._shouldBeConnected = false
		this._clearConnectionAttemptTimer()
		if (this.socket?.connecting) {
			const pending = this.socket
			delete this.socket
			pending.destroy()
		}
		return super.disconnect(timeout)
	}

	protected handleClose(): void {
		if (this.keepaliveIntervalTimer) clearInterval(this.keepaliveIntervalTimer)
		this.socket?.destroy()
	}

	private _autoReconnectionAttempt(): void {
		if (this._autoReconnect) {
			if (this._reconnectAttempts > 0) {
				// no reconnection if no valid reconnectionAttemps is set
				if (this._reconnectAttempt >= this._reconnectAttempts) {
					// if current attempt is not less than max attempts
					// reset reconnection behaviour
					this._clearConnectionAttemptTimer()
					this.status = ConnectionStatus.Disconnected
					return
				}
				// new attempt if not already connected
				if (this.status !== ConnectionStatus.Connected) {
					this._reconnectAttempt++
					this.connect().catch(() => null)
				}
			}
		}
	}

	private _clearConnectionAttemptTimer() {
		// @todo create event telling reconnection ended with result: true/false
		// only if reconnection interval is true
		this._reconnectAttempt = 0
		if (this._connectionAttemptTimer) clearInterval(this._connectionAttemptTimer)
		delete this._connectionAttemptTimer
	}

	private _onConnect() {
		this._clearConnectionAttemptTimer()
		this.startKeepAlive()
		// this._sentKeepalive = Date.now()
		// this._receivedKeepalive = this._sentKeepalive + 1 // for some reason keepalive doesn't return directly after conn.
		this.status = ConnectionStatus.Connected
		this.emit('connected')
	}

	private _onError(error: Error) {
		if (error.message.match(/ECONNREFUSED/)) {
			return // we handle this internally through reconnections
		}
		this.emit('error', error)
	}

	private _onClose(_hadError: boolean) {
		if (this.status !== ConnectionStatus.Disconnected) this.emit('disconnected')
		this.status = ConnectionStatus.Disconnected

		if (this._shouldBeConnected === true) {
			this.emit('connecting')
			this.connect().catch(() => null)
		}
	}
}

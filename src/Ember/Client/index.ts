import {
	EmberValue,
	RootElement,
	QualifiedElement,
	TreeElement,
	NumberedTreeNode,
	EmberTypedValue,
	RootType,
	Collection,
	Root,
} from '../../types/types'
import { InvocationResult } from '../../model/InvocationResult'
import { Matrix } from '../../model/Matrix'
import { EmberElement, ElementType } from '../../model/EmberElement'
import {
	Command,
	GetDirectoryImpl,
	SubscribeImpl,
	UnsubscribeImpl,
	Unsubscribe,
	GetDirectory,
	CommandType,
	FieldFlags,
	Subscribe,
	Invoke,
} from '../../model/Command'
import { Parameter, ParameterImpl } from '../../model/Parameter'
import { Connection, ConnectionDisposition, ConnectionOperation } from '../../model/Connection'
import { EmberNode } from '../../model/EmberNode'
import { EventEmitter } from 'eventemitter3'
import { S101Client } from '../Socket'
import { getPath, assertQualifiedEmberNode, insertCommand, updateProps, isEmptyNode } from '../Lib/util'
import { berEncode } from '../../encodings/ber'
import { NumberedTreeNodeImpl, QualifiedElementImpl } from '../../model/Tree'
import { EmberFunction } from '../../model/EmberFunction'
import { DecodeResult } from '../../encodings/ber/decoder/DecodeResult'
import { StreamEntry } from '../../model/StreamEntry'
import { StreamManager } from './StreamManager'
import { ConnectionStatus } from './ConnectionStatus'

export { ConnectionStatus } from './ConnectionStatus'

export type RequestPromise<T> = Promise<RequestPromiseArguments<T>>
export interface RequestPromiseArguments<T> {
	sentOk: boolean
	reqId?: string
	cancel?: () => void
	response?: Promise<T>
}

export enum ExpectResponse {
	None = 'none',
	Any = 'any',
	HasChildren = 'has-children',
}

export interface Request {
	reqId: string
	node: RootElement
	// Basic validation of the response change
	nodeResponse: ExpectResponse
	resolve: (res: any) => void
	reject: (err: Error) => void
	cb?: (EmberNode: TreeElement<EmberElement>) => void
	message: Buffer
	firstSent: number
	lastSent: number
}

export interface Subscription {
	path: string | undefined // undefined implies root level
	cb: (EmberNode: TreeElement<EmberElement>) => void
}

export interface Change {
	path: string | undefined
	node: RootElement
	emptyNode?: boolean
}

export type EmberClientEvents = {
	error: [Error]
	warn: [Error]

	connected: []
	disconnected: []
	streamUpdate: [path: string, value: EmberValue]
}

export class EmberClient extends EventEmitter<EmberClientEvents> {
	host: string
	port: number
	tree: Collection<NumberedTreeNode<EmberElement>> = []

	private _streamManager: StreamManager
	private _requests = new Map<string, Request>()
	private _lastInvocation = 0
	private _client: S101Client
	private _subscriptions: Array<Subscription> = []

	private _timeout = 3000
	private _resendTimeout = 1000
	private _resends = false
	private _timer: NodeJS.Timeout

	constructor(host: string, port = 9000, timeout = 3000, enableResends = false, resendTimeout = 1000) {
		super()

		this.host = host
		this.port = port
		this._timeout = timeout
		this._resendTimeout = resendTimeout
		this._resends = enableResends
		this._streamManager = new StreamManager()

		// Forward stream events from StreamManager
		this._streamManager.on('streamUpdate', (path, value) => {
			this.emit('streamUpdate', path, value)
		})

		// resend timer runs at greatest common divisor of timeouts and resends
		const findGcd = (a: number, b: number) => {
			// assuming a and b are greater than 0
			while (b) {
				const t = b
				b = a % b
				a = t
			}
			return a
		}
		this._timer = setInterval(() => this._resendTimer(), findGcd(this._timeout, this._resendTimeout))

		this._client = new S101Client(this.host, this.port)
		this._client.on('emberTree', (tree: DecodeResult<Root>) => {
			// Regular ember tree
			// Frames after disconnect() began belong to the ended session.
			if (!this.connected) return
			this._handleIncoming(tree)
		})
		this._client.on('emberStreamTree', (tree: DecodeResult<Root>) => {
			// Ember Tree with Stream
			const entries = tree.value as Collection<StreamEntry>
			this._streamManager.updateStreamValues(entries)
		})

		this._client.on('error', (e) => this.emit('error', e))
		this._client.on('connected', () => this.emit('connected'))
		this._client.on('disconnected', () => {
			this._endSession()
			this.emit('disconnected')
		})
	}

	/**
	 * Forgets everything that belonged to the connection that ended. Runs once per connection: on a natural close
	 * from the 'disconnected' event, and on disconnect(), which closes without that event.
	 */
	private _endSession(): void {
		this._rejectPendingRequests()
		// The provider forgets subscriptions when the connection ends, so the
		// callbacks would never fire again; callers subscribe anew after
		// reconnecting, which would otherwise stack duplicates on every reconnect.
		this._subscriptions = []
		this._streamManager.clear()
		// The cached tree may be out of date by the time we reconnect, and nodes
		// found in it would never be requested (nor subscribed to) again.
		this._clearTree()
	}

	/**
	 * Rejects every request still waiting for a reply: none can arrive once the socket is gone.
	 */
	private _rejectPendingRequests(): void {
		this._requests.forEach((req) => {
			req.reject(new Error('Socket was disconnected'))
			this._requests.delete(req.reqId)
		})
	}

	/**
	 * Empties the tree in place, so a reference to `tree` held by a caller is emptied too.
	 */
	private _clearTree(): void {
		if (Array.isArray(this.tree)) {
			this.tree.length = 0
		} else {
			for (const key of Object.keys(this.tree)) delete this.tree[Number(key)]
		}
	}

	/**
	 * Opens an s101 socket to the provider.
	 * @param host The host of the emberplus provider
	 * @param port Port of the provider
	 */
	async connect(host?: string, port?: number): Promise<void | Error> {
		if (host) this.host = host
		if (port) this.port = port

		if (!this.host) return Promise.reject('No host specified')

		this._client.address = this.host
		this._client.port = this.port

		return this._client.connect()
	}

	/**
	 * Closes the s101 socket to the provider
	 */
	async disconnect(): Promise<void> {
		// Closing on purpose marks the socket disconnected before it closes, so no 'disconnected' event follows to
		// clean up after an established connection: do it here. A connection that already dropped was cleaned up then.
		const wasConnected = this.connected
		await this._client.disconnect()
		if (wasConnected) {
			this._endSession()
		} else {
			// Requests sent while the socket was still connecting were accepted (the socket buffers the writes), but
			// disconnecting destroys that socket before it connects, so no reply can come for them.
			this._rejectPendingRequests()
		}
	}

	/**
	 * Discards any outgoing connections, removes all requests and clears any timing loops
	 *
	 * This is destructive, using this class after discarding will cause errors.
	 */
	discard(): void {
		this.disconnect().catch(() => null) // we're not worried about errors after this
		this._client.removeAllListeners()
		// @ts-expect-error: after using this method, properties are no longer expected to always exist
		delete this._client
		this._rejectPendingRequests()
		clearInterval(this._timer)
	}

	get connected(): boolean {
		return this._client.status === ConnectionStatus.Connected
	}

	/** Ember+ commands: */
	async getDirectory(
		node: RootElement | Collection<RootElement>,
		dirFieldMask?: FieldFlags,
		cb?: (EmberNode: TreeElement<EmberElement>) => void
	): RequestPromise<Root | RootElement> {
		if (!node) {
			throw new Error('No node specified')
		}
		const command: GetDirectory = new GetDirectoryImpl(dirFieldMask)

		if (!('number' in node || 'path' in node)) {
			if (cb)
				this._subscriptions.push({
					path: undefined,
					cb,
				})

			return this._sendRequest<Root>(new NumberedTreeNodeImpl(0, command), ExpectResponse.Any)
		}

		if (cb)
			this._subscriptions.push({
				path: getPath(node),
				cb,
			})

		return this._sendCommand<RootElement>(node, command, ExpectResponse.HasChildren)
	}
	async subscribe(
		node: RootElement | Array<RootElement>,
		cb?: (EmberNode: TreeElement<EmberElement>) => void
	): RequestPromise<Root | void> {
		if (!node) {
			throw new Error('No node specified')
		}

		const command: Subscribe = new SubscribeImpl()

		if (Array.isArray(node)) {
			if (cb)
				this._subscriptions.push({
					path: undefined,
					cb,
				})

			return this._sendRequest<Root>(new NumberedTreeNodeImpl(0, command), ExpectResponse.Any)
		}

		// Check if this is a Parameter with streamIdentifier
		if (node.contents.type === ElementType.Parameter) {
			const parameter = node.contents
			if (parameter.streamIdentifier !== undefined) {
				this._streamManager.registerParameter(parameter, getPath(node))
			}
		}

		if (cb)
			this._subscriptions.push({
				path: getPath(node),
				cb,
			})

		return this._sendCommand<void>(node, command, ExpectResponse.None)
	}
	async unsubscribe(node: NumberedTreeNode<EmberElement> | Array<RootElement>): RequestPromise<Root | void> {
		if (!node) {
			throw new Error('No node specified')
		}

		const command: Unsubscribe = new UnsubscribeImpl()

		if (Array.isArray(node)) {
			// root subscriptions are tracked with undefined path
			this._subscriptions = this._subscriptions.filter((subscription) => subscription.path !== undefined)
			return this._sendRequest<Root>(new NumberedTreeNodeImpl(0, command), ExpectResponse.Any)
		}

		const path = getPath(node)

		// Remove all matching subscriptions for the path in one pass
		this._subscriptions = this._subscriptions.filter((subscription) => subscription.path !== path)

		// Deregister from StreamManager if this was a Parameter with streamIdentifier
		if (!Array.isArray(node) && node.contents.type === ElementType.Parameter) {
			const parameter = node.contents
			if (parameter.streamIdentifier !== undefined) {
				this._streamManager.unregisterParameter(path)
			}
		}

		return this._sendCommand<void>(node, command, ExpectResponse.None)
	}
	async invoke(
		node: NumberedTreeNode<EmberFunction> | QualifiedElement<EmberFunction>,
		...args: Array<EmberTypedValue>
	): RequestPromise<InvocationResult> {
		if (!node) {
			throw new Error('No node specified')
		}

		// TODO - validate arguments
		const command: Invoke = {
			type: ElementType.Command,
			number: CommandType.Invoke,
			invocation: {
				id: ++this._lastInvocation,
				args,
			},
		}
		return this._sendCommand<InvocationResult>(node, command, ExpectResponse.Any)
	}

	/** Sending ember+ values */
	async setValue(
		node: QualifiedElement<Parameter> | NumberedTreeNode<Parameter>,
		value: EmberValue,
		awaitResponse = true
	): RequestPromise<TreeElement<Parameter>> {
		if (!node) {
			throw new Error('No node specified')
		}

		// TODO - validate value

		// Send only the path and the value, as the specification's examples and Lawo's libember do. The parameter type
		// only decides how the value is encoded. The tree is updated when the provider replies.
		const request = new QualifiedElementImpl<Parameter>(
			getPath(node),
			new ParameterImpl(node.contents.parameterType, undefined, undefined, value)
		)

		return this._sendRequest<TreeElement<Parameter>>(request, awaitResponse ? ExpectResponse.Any : ExpectResponse.None)
	}
	async matrixConnect(
		matrix: QualifiedElement<Matrix> | NumberedTreeNode<Matrix>,
		target: number,
		sources: Array<number>
	): RequestPromise<TreeElement<Matrix>> {
		return this._matrixMutation(matrix, target, sources, ConnectionOperation.Connect)
	}
	async matrixDisconnect(
		matrix: QualifiedElement<Matrix> | NumberedTreeNode<Matrix>,
		target: number,
		sources: Array<number>
	): RequestPromise<TreeElement<Matrix>> {
		return this._matrixMutation(matrix, target, sources, ConnectionOperation.Disconnect)
	}
	async matrixSetConnection(
		matrix: QualifiedElement<Matrix> | NumberedTreeNode<Matrix>,
		target: number,
		sources: Array<number>
	): RequestPromise<TreeElement<Matrix>> {
		return this._matrixMutation(matrix, target, sources, ConnectionOperation.Absolute)
	}

	/** Getting the tree: */
	async expand(node: NumberedTreeNode<EmberElement> | Collection<RootElement>): Promise<void> {
		if (!node) {
			throw new Error('No node specified')
		}

		if (!('number' in node)) {
			await (
				await this.getDirectory(node)
			).response
			for (const root of Object.values<NumberedTreeNode<EmberElement>>(this.tree)) await this.expand(root)
			return
		}

		const emberNodes = [node]
		const canBeExpanded = (node: NumberedTreeNode<EmberElement>) => {
			if (node.contents.type === ElementType.Node) {
				return (node as NumberedTreeNode<EmberNode>).contents.isOnline !== false
			} else {
				return node.contents.type !== ElementType.Parameter && node.contents.type !== ElementType.Function
			}
		}

		let curEmberNode
		while ((curEmberNode = emberNodes.shift())) {
			if (curEmberNode.children) {
				emberNodes.push(...Object.values<NumberedTreeNode<EmberElement>>(curEmberNode.children).filter(canBeExpanded))
			} else {
				const req = await this.getDirectory(curEmberNode)
				if (!req.response) continue
				const res = (await req.response) as RootElement
				if (res.children) {
					Object.values<NumberedTreeNode<EmberElement>>(res.children).forEach(
						(c) => canBeExpanded(c) && emberNodes.push(c)
					)
				}
			}
		}
	}
	async getElementByPath(
		path: string,
		cb?: (EmberNode: TreeElement<EmberElement>) => void,
		delimiter = '.'
	): Promise<TreeElement<EmberElement> | undefined> {
		const getNodeInCollection = (elements: Collection<NumberedTreeNode<EmberElement>>, identifier: string) =>
			Object.values<NumberedTreeNode<EmberElement>>(elements || {}).find(
				(r) =>
					r.number === Number(identifier) ||
					(r.contents as EmberNode).identifier === identifier ||
					(r.contents as EmberNode).description === identifier
			)
		const getNextChild = (node: TreeElement<EmberElement>, identifier: string) =>
			node.children && getNodeInCollection(node.children, identifier)

		const numberedPath: Array<number> = []
		const pathArr = path.split(delimiter)
		const firstIdentifier = pathArr.shift()
		if (!firstIdentifier) throw new Error('Expected at least one segment in the path')

		let tree: NumberedTreeNode<EmberElement> | undefined = getNodeInCollection(this.tree, firstIdentifier)
		if (tree?.number !== undefined) numberedPath.push(tree.number)

		while (pathArr.length) {
			const i = pathArr.shift()
			if (i === undefined) break // TODO - this will break the loop if the path was `1..0`
			if (!tree) break

			let next = getNextChild(tree, i)
			if (!next) {
				const req = await this.getDirectory(tree)
				tree = (await req.response) as NumberedTreeNode<EmberElement>
				next = getNextChild(tree, i)
			}
			tree = next

			if (!tree) throw new Error(`Could not find node ${i} on given path ${numberedPath.join()}`)
			if (tree?.number !== undefined) numberedPath.push(tree.number)
		}

		if (cb && numberedPath) {
			this._subscriptions.push({
				path: numberedPath.join('.'),
				cb,
			})
		}

		if (tree?.contents.type === ElementType.Parameter) {
			// do an additional getDirectory because Providers do not _have_ to send updates without that (should vs shall).
			// Don't wait for the reply, as some providers never answer one. A reply updates the tree and calls cb.
			await this._sendCommand(tree, new GetDirectoryImpl(), ExpectResponse.None)
		}

		return tree
	}

	// This function handles the fact that the path in the Ember+ tree is not always the same as the path in requested from the provider
	getInternalNodePath(node: TreeElement<EmberElement>): string | undefined {
		if ('path' in node && typeof node.path === 'string') {
			// QualifiedElement case
			return node.path
		} else if ('number' in node) {
			// NumberedTreeNode case
			const numbers: number[] = []
			let current: NumberedTreeNode<EmberElement> | undefined = node as NumberedTreeNode<EmberElement>

			while (current) {
				numbers.unshift(current.number)
				if (current.parent && 'number' in current.parent) {
					current = current.parent as NumberedTreeNode<EmberElement>
				} else {
					current = undefined
				}
			}

			return numbers.join('.')
		}

		return undefined
	}

	private async _matrixMutation(
		matrix: QualifiedElement<Matrix> | NumberedTreeNode<Matrix>,
		target: number,
		sources: Array<number>,
		operation: ConnectionOperation
	) {
		if (!matrix) {
			throw new Error('No matrix specified')
		}

		const connection: Connection = {
			operation,
			target,
			sources,
		}

		// Send only the path and the connection, as the specification's examples and Lawo's libember do. Leaving out
		// the contents leaves out the identifier they require. The tree is updated when the provider replies.
		const request = new QualifiedElementImpl<Matrix>(getPath(matrix), {
			type: ElementType.Matrix,
			connections: { [target]: connection },
		} as Matrix)

		return this._sendRequest<TreeElement<Matrix>>(request, ExpectResponse.Any)
	}

	private async _sendCommand<T>(node: RootElement, command: Command, expectResponse: ExpectResponse) {
		// assert a qualified EmberNode
		const qualifiedEmberNode = assertQualifiedEmberNode(node)
		// insert command
		const commandEmberNode = insertCommand(qualifiedEmberNode, command)
		// send request
		return this._sendRequest<T>(commandEmberNode, expectResponse)
	}

	private async _sendRequest<T>(node: RootElement, expectResponse: ExpectResponse): RequestPromise<T> {
		const reqId = Math.random().toString(24).substr(-4)
		const requestPromise: RequestPromiseArguments<T> = {
			reqId,
			sentOk: false,
		}

		const message = berEncode([node], RootType.Elements)

		if (expectResponse !== ExpectResponse.None) {
			const p = new Promise<T>((resolve, reject) => {
				const request: Request = {
					reqId,
					node,
					nodeResponse: expectResponse,
					resolve,
					reject,
					message,
					firstSent: Date.now(),
					lastSent: Date.now(),
				}
				this._requests.set(reqId, request)

				requestPromise.cancel = () => {
					reject(new Error('Request cancelled'))
					this._requests.delete(reqId)
				}
			})
			requestPromise.response = p
		}

		const sentOk = this._client.sendBER(message) // TODO - if sending multiple values to same path, should we do synchronous requests?

		if (!sentOk && requestPromise.cancel) {
			this._requests.get(reqId)?.reject(new Error('Request was not sent correctly'))
			this._requests.delete(reqId)
		}

		return {
			...requestPromise,
			sentOk,
		}
	}

	private _handleIncoming(incoming: DecodeResult<Root>) {
		const node = incoming.value

		// update tree:
		const changes = this._applyRootToTree(node)

		// check for subscriptiions:
		for (const change of changes) {
			const subscriptions = this._subscriptions.filter((s) => s.path === change.path)
			if (change.node) {
				for (const subscription of subscriptions) {
					subscription.cb(change.node)
				}
			}
		}

		// check for any outstanding requests and resolve them
		// iterate over requests, check path, if Invocation check id
		// resolve requests
		for (const change of changes) {
			const reqs = Array.from(this._requests.values()).filter(
				(s) => (!('path' in s.node) && !change.path) || ('path' in s.node && s.node.path === change.path)
			)
			for (const req of reqs) {
				// Don't complete the response, if the call was expecting the children to be loaded
				if (req.nodeResponse === ExpectResponse.HasChildren && !change.node.children) {
					if (change.node.contents.type === ElementType.Parameter || change.node.contents.type === ElementType.Matrix) {
						// leaves: their children only ever hold a command, so don't wait for any
					} else if (change.emptyNode) {
						// update comes from an empty node, so we can't continue anyway
					} else {
						continue
					}
				}

				if (req.cb) req.cb(change.node)
				if (req.resolve) {
					req.resolve(change.node)
					this._requests.delete(req.reqId)
				}
			}
		}

		// at last, emit the errors for logging purposes
		incoming.errors?.forEach((e) => this.emit('warn', e))
	}

	private _applyRootToTree(node: Root): Array<Change> {
		const changes: Array<Change> = []

		if ('id' in node) {
			// node is an InvocationResult
			this._requests.forEach((req) => {
				if (req.node.contents.type === ElementType.Function) {
					if (req.node.children && req.node.children[0]) {
						if ('invocation' in (req.node.children[0].contents as Invoke)) {
							if (
								(req.node.children[0].contents as Invoke).invocation?.id &&
								(req.node.children[0].contents as Invoke).invocation?.id === node.id
							) {
								req.resolve(node)
								this._requests.delete(req.reqId)
							}
						}
					}
				}
			})
		} else {
			// EmberNode is not an InvocationResult

			// walk tree
			for (const rootElement of Object.values<RootElement>(node as Collection<RootElement>)) {
				if ('identifier' in rootElement) {
					// rootElement is a StreamEntry
					continue
				} else if ('path' in rootElement) {
					// element is qualified
					const path: Array<string> = rootElement.path.split('.')
					let tree = this.tree[Number(path.shift())]
					let inserted = false

					if (!tree) {
						if (path.length) {
							// Assuming this means that no get directory was done on the root of the tree.
							changes.push({ path: rootElement.path, node: rootElement })
							continue
						} else {
							const number = Number(rootElement.path)
							// Insert node into root
							this.tree[number] = new NumberedTreeNodeImpl(number, rootElement.contents, rootElement.children)
							changes.push(...this._rootInsertChanges(this.tree[number], rootElement))
							continue
						}
					}

					let ancestorMissing = false
					for (let i = 0; i < path.length; i++) {
						const number = Number(path[i])
						if (!tree.children?.[number]) {
							if (i < path.length - 1) {
								// An ancestor of this element has not been discovered yet. Never put the element in
								// the ancestor's slot: a later directory reply would attach the ancestor's children
								// to it, and lookups by number would return this element, with its own path, in the
								// ancestor's place. Report it as when the root itself is missing.
								changes.push({ path: rootElement.path, node: rootElement })
								ancestorMissing = true
								break
							}
							if (!tree.children) tree.children = {}
							tree.children[number] = {
								...rootElement,
								number,
								parent: tree,
							}
							changes.push({
								path: rootElement.path.split('.').slice(0, -1).join('.'),
								node: tree,
							})
							inserted = true
							break
						}
						tree = tree.children[number]
					}

					if (inserted || ancestorMissing) continue
					changes.push(...this._updateTree(rootElement, tree))
				} else {
					if (rootElement.children) {
						if (this.tree[rootElement.number]) {
							changes.push(...this._updateTree(rootElement, this.tree[rootElement.number]))
						} else {
							this.tree[rootElement.number] = rootElement
							changes.push(...this._rootInsertChanges(rootElement, rootElement))
						}
					} else if (isEmptyNode(rootElement)) {
						// empty node on the root of the tree must mean we have done a getDir on that specific node
						changes.push({ path: rootElement.number + '', node: rootElement, emptyNode: true })
					} else {
						// this must have been something on the root of the tree (like GetDirectory)
						this.tree[rootElement.number] = rootElement
						changes.push({ path: undefined, node: rootElement })
					}
				}
			}
		}

		return changes
	}

	/**
	 * The changes for an element added to the root of the tree. The root changed, for directory subscribers. So did
	 * the element's own path: a request to that path, such as a command on a node kept from before the tree was
	 * cleared, waits for a change there, as it would have when the element was already in the tree.
	 */
	private _rootInsertChanges(node: NumberedTreeNode<EmberElement>, update: TreeElement<EmberElement>): Array<Change> {
		return [
			{ path: getPath(node), node, emptyNode: isEmptyNode(update) },
			{ path: undefined, node },
		]
	}

	private _updateTree(update: TreeElement<EmberElement>, tree: NumberedTreeNode<EmberElement>): Array<Change> {
		const changes: Array<Change> = []

		if (update.contents.type === tree.contents.type) {
			changes.push({ path: getPath(tree), node: tree, emptyNode: isEmptyNode(update) })
			// changes.push({ path: getPath(tree), node: tree })
			switch (tree.contents.type) {
				case ElementType.Node:
					this._updateEmberNode(update.contents as EmberNode, tree.contents)
					break
				case ElementType.Parameter:
					this._updateParameter(update.contents as Parameter, tree.contents)
					break
				case ElementType.Matrix:
					this._updateMatrix(update.contents as Matrix, tree.contents)
					break
			}
		}
		if (update.children) {
			const treePath = getPath(tree)
			if (!tree.children) {
				changes.push({ path: treePath, node: tree })
				tree.children = update.children
				for (const c of Object.values<NumberedTreeNode<EmberElement>>(update.children)) {
					c.parent = tree
				}
			} else {
				// Update existing children and insert missing children without recursing into undefined nodes.
				let insertedChild = false
				for (const child of Object.values<NumberedTreeNode<EmberElement>>(update.children)) {
					const i = child.number
					const oldChild = tree.children[i]
					if (oldChild) {
						changes.push(...this._updateTree(child, oldChild))
					} else {
						child.parent = tree
						tree.children[i] = child
						insertedChild = true
					}
				}
				if (insertedChild && !changes.some((change) => change.path === treePath && change.node === tree)) {
					changes.push({ path: treePath, node: tree })
				}
			}
		}

		return changes
	}

	private _updateEmberNode(update: EmberNode, EmberNode: EmberNode) {
		updateProps<EmberNode>(EmberNode, update, ['isOnline'])
	}

	private _updateParameter(update: Parameter, parameter: Parameter) {
		updateProps<Parameter>(parameter, update, ['value', 'isOnline', 'access'])
	}

	private _updateMatrix(update: Matrix, matrix: Matrix) {
		// connections are merged below, since a report may cover only the targets that changed
		updateProps<Matrix>(matrix, update, ['targets', 'targetCount', 'sources', 'sourceCount'])

		// update connections
		if (update.connections) {
			if (matrix.connections) {
				// matrix already has connections
				for (const connection of Object.values<Connection>(update.connections as { [target: number]: Connection })) {
					// A pending connect isn't current yet, so its sources aren't either. Every other report, a locked
					// one included, holds the target's absolute current sources.
					if (connection.disposition !== ConnectionDisposition.Pending) {
						let exists = false
						for (const i in matrix.connections) {
							if (matrix.connections[i].target === connection.target) {
								// found connection to update
								exists = true
								matrix.connections[i].sources = connection.sources
								// keep the latest report's disposition, so an earlier Pending doesn't stay behind
								if (connection.disposition) {
									matrix.connections[i].disposition = connection.disposition
								} else {
									delete matrix.connections[i].disposition
								}
							}
						}

						if (!exists) {
							// connection to target does not exist yet
							matrix.connections[connection.target] = {
								target: connection.target,
								sources: connection.sources,
								// same as an update: keep the reported disposition (never Pending here, Locked included)
								...(connection.disposition ? { disposition: connection.disposition } : {}),
							}
						}
					}
				}
			} else {
				// connections have not been set yet
				matrix.connections = update.connections
			}
		}
	}

	private _resendTimer() {
		if (this.connected) {
			this._requests.forEach((req) => {
				const sinceSent = Date.now() - req.lastSent
				const sinceFirstSent = Date.now() - req.firstSent
				if (this._resends && sinceSent >= this._resendTimeout) {
					const sent = this._client.sendBER(req.message)
					if (sent) {
						req.lastSent = Date.now()
					} else {
						req.reject(new Error('Request was not sent correctly'))
					}
				}
				if (sinceFirstSent >= this._timeout) {
					req.reject(new Error('Request timed out'))
					this._requests.delete(req.reqId)
				}
			})
		}
	}
}

/**
 * WebSocket synchronization server
 * Used to coordinate inspector connection with test execution
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type * as Http from 'node:http';
import type { IncomingMessage, Server as HTTPServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket, type RawData } from 'ws';

// node:http is loaded with require, not import: Node's ESM view of a builtin reads every export,
// and http.WebSocket is a lazy getter that loads Node's bundled undici and http2 — about 40 ms of
// every Stryker worker's plugin load, for modules the runner never uses (see
// tests/00-integration/plugin-load-integration.test.ts).
const { createServer } = createRequire(import.meta.url)('node:http') as typeof Http;

/**
 * Whether an upgrade request's URL is exactly `expected` (`/sync/<token>`),
 * compared in constant time so the comparison does not leak the token.
 */
function isExpectedPath(url: string | undefined, expected: Buffer): boolean {
    if(url === undefined) {
        return false;
    }
    const actual = Buffer.from(url);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Decode a 'ws' message payload as UTF-8 text. RawData is a union of
 * Buffer | ArrayBuffer | Buffer[] (the last for fragmented messages) — calling
 * `.toString()` directly on the union risks the default Object stringification
 * ('[object ArrayBuffer]') for the ArrayBuffer case, so each case is decoded
 * explicitly instead.
 */
function rawDataToString(data: RawData): string {
    if(Array.isArray(data)) {
        return Buffer.concat(data).toString('utf8');
    }
    return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
}

/** The word that starts a drain request on the sync socket (see {@link SyncServer.setDrainHandler}). */
const DRAIN_REQUEST = 'drain-request';

/**
 * A child's request to be told when the runner has received every inspector
 * event it sent. The coverage preload sends `drain-request <n>`, where `<n>` is
 * the number of times its beforeEach ran during its evaluation (once per test
 * attempt, unless an earlier project preload's beforeEach threw): once for the
 * whole run, or once per test file under `--isolate` (formatDrainRequest in
 * src/coverage/preload-logic.ts writes it).
 */
export interface DrainRequest {
    /** The number of times the preload's beforeEach ran in this evaluation; undefined when the request carried no valid count. */
    startedTests: number | undefined
}

/**
 * The drain request in a sync-socket message, or null when the message is not
 * one. A request whose count is missing or not a non-negative safe integer is
 * still a request (the child is waiting for an answer), without a count.
 */
export function parseDrainRequest(text: string): DrainRequest | null {
    if(text === DRAIN_REQUEST) {
        return { startedTests: undefined };
    }
    if(!text.startsWith(`${DRAIN_REQUEST} `)) {
        return null;
    }
    const count = text.slice(DRAIN_REQUEST.length + 1);
    const startedTests = Number(count);
    return { startedTests: /^\d+$/.test(count) && Number.isSafeInteger(startedTests) ? startedTests : undefined };
}

/** One client's drain request, queued until the handler is free to serve it. */
interface QueuedDrainRequest {
    ws:      WebSocket
    request: DrainRequest
}

/**
 * The drain requests of one run. Replaced whole by {@link SyncServer.close}, so
 * a handler call still in flight then can only touch the state it started in,
 * and that state serves nothing more.
 */
interface DrainState {
    /** Registered via {@link SyncServer.setDrainHandler}; null until then. */
    handler:   ((request: DrainRequest) => Promise<void>) | null
    /** Told of each request dropped unserved; registered with the handler. */
    onDropped: ((request: DrainRequest) => void) | null
    /** Requests dropped before `onDropped` was registered, for it to be told of then. */
    dropped:   DrainRequest[]
    /** Requests waiting for the handler, in arrival order. */
    queue:     QueuedDrainRequest[]
    /** Clients with a request queued or being served: a repeat from one of them is folded into it. */
    pending:   Set<WebSocket>
    /** Whether a handler call is in flight. */
    busy:      boolean
    /** Set by {@link SyncServer.close}: nothing more is served from this state, and what is left in its queue was dropped. */
    closed:    boolean
}

function newDrainState(): DrainState {
    return { handler: null, onDropped: null, dropped: [], queue: [], pending: new Set(), busy: false, closed: false };
}

/** Tell `drain`'s listener that `request` will never be served, or keep it for the listener to come. */
function reportDropped(drain: DrainState, request: DrainRequest): void {
    if(drain.onDropped === null) {
        drain.dropped.push(request);
    } else {
        drain.onDropped(request);
    }
}

export interface SyncServerOptions {
    /**
   * Optional HTTP server factory for dependency injection (testing)
   * @default createServer
   */
    createHttpServer?: typeof createServer

    /**
   * Optional WebSocketServer class for dependency injection (testing)
   * @default WebSocketServer
   */
    WebSocketServerClass?: typeof WebSocketServer

    /**
   * Optional WebSocket OPEN state constant for dependency injection (testing)
   * @default WebSocket.OPEN
   */
    webSocketOpenState?: number
}

/**
 * Simple WebSocket synchronization server
 * Allows preload script to wait for "ready" signal before proceeding with tests
 */
export class SyncServer {
    /**
   * This server's random token. A client must dial `/sync/<token>`; any other
   * path is refused at the upgrade (401). The runner hands it to its child in
   * `__STRYKER_SYNC_TOKEN__`. Without it, a child whose own server has already
   * closed could reach a sync server of another run that the OS has since
   * given the same port, and be released by that run's 'ready'.
   */
    readonly token = randomBytes(16).toString('hex');
    private httpServer:                    HTTPServer | null = null;
    private wss:                           WebSocketServer | null = null;
    private clients = new Set<WebSocket>();
    private readyLatched =                 false;
    private listeningPort:                 number | undefined;
    private readonly createHttpServer:     typeof createServer;
    private readonly WebSocketServerClass: typeof WebSocketServer;
    private readonly webSocketOpenState:   number;

    /**
   * The drain handshake's requests and handler — the mechanism that proves the
   * inspector WebSocket stream has been fully drained before the test child
   * process is allowed to exit. Without it, the child could exit before the
   * parent has processed the last inspector events under CPU contention,
   * truncating the stream. See {@link setDrainHandler}.
   */
    private drain = newDrainState();

    constructor(options: SyncServerOptions = {}) {
        this.createHttpServer = options.createHttpServer ?? createServer;
        this.WebSocketServerClass = options.WebSocketServerClass ?? WebSocketServer;
        this.webSocketOpenState = options.webSocketOpenState ?? WebSocket.OPEN;
    }

    /**
   * The loopback port the server is listening on, which the OS chose when
   * {@link start} bound it. Throws before then: there is no port to hand out.
   */
    get port(): number {
        if(this.listeningPort === undefined) {
            throw new Error('the sync server is not listening yet');
        }
        return this.listeningPort;
    }

    /**
   * Start the WebSocket server on a free loopback port; see {@link port}.
   */
    async start(): Promise<void> {
        // Stryker disable next-line BlockStatement: removing Promise body means resolve() never called → start() never resolves → Timeout
        return new Promise((resolve, reject) => {
            // Stryker disable next-line BlockStatement: removing try body means httpServer/wss never created and resolve() never called → start() never resolves → Timeout
            try {
                // Create HTTP server to handle WebSocket upgrades and 404s
                this.httpServer = this.createHttpServer((req, res) => {
                    if(req.url === '/sync') {
                        // WebSocket upgrade requests should be handled by ws
                        res.writeHead(400);
                        res.end('WebSocket upgrade failed');
                    } else {
                        // Non-WebSocket requests get 404
                        res.writeHead(404);
                        res.end('Not found');
                    }
                });

                // Create WebSocket server attached to HTTP server. No `path` option:
                // verifyClient alone decides, accepting only /sync/<token>.
                const expectedPath = Buffer.from(`/sync/${this.token}`);
                this.wss = new this.WebSocketServerClass({
                    server:       this.httpServer,
                    verifyClient: ({ req }: { req: IncomingMessage }) => isExpectedPath(req.url, expectedPath),
                });

                // Track client connections
                this.wss.on('connection', (ws) => {
                    this.clients.add(ws);

                    // If ready was already signalled before this client connected,
                    // deliver the latch immediately so the preload doesn't stall.
                    if(this.readyLatched && ws.readyState === this.webSocketOpenState) {
                        try {
                            ws.send('ready');
                        } catch{
                            // Ignore send errors - client may have disconnected
                        }
                    }

                    ws.on('close', () => {
                        this.clients.delete(ws);
                        this.forgetQueuedDrainRequest(ws);
                    });

                    // Only one inbound message type is understood: a drain request (see
                    // setDrainHandler / parseDrainRequest). Anything else is ignored —
                    // this remains otherwise a one-way (server-to-client) signal server.
                    ws.on('message', (data) => {
                        const request = parseDrainRequest(rawDataToString(data));
                        if(request) {
                            this.handleDrainRequest(ws, request);
                        }
                    });
                });

                // Handle server errors
                this.httpServer.on('error', reject);

                // Start listening. Bind to loopback only (never all interfaces): the
                // sync channel is a local control signal and must not be reachable from
                // other hosts. 127.0.0.1 matches the inspector (--inspect=127.0.0.1:0),
                // and the preload dials the same literal address. Port 0: the OS picks a
                // port that is free as it binds; a port probed free beforehand and
                // released could be taken by another process first. {@link port} reads
                // back what was bound, for the child's environment.
                const httpServer = this.httpServer;
                // Stryker disable next-line BlockStatement: removing listen callback body means resolve() never called → start() never resolves → Timeout
                httpServer.listen(0, '127.0.0.1', () => {
                    this.listeningPort = (httpServer.address() as AddressInfo).port;
                    resolve();
                });
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    /**
   * Signal all connected clients that they can proceed.
   * After this call the ready state is latched: any client that connects
   * later will receive the 'ready' message immediately upon connection.
   */
    signalReady(): void {
        this.readyLatched = true;
        for(const client of this.clients) {
            try {
                if(client.readyState === this.webSocketOpenState) {
                    client.send('ready');
                }
            } catch{
                // Ignore send errors - client may have disconnected
            }
        }
    }

    /**
   * Register the async callback that proves the inspector stream has
   * drained. This handshake exists so the test child process is only
   * allowed to exit once the parent has confirmed it has fully processed
   * every inspector event, preventing a truncation/data-loss race where the
   * child exits first under CPU contention. When a connected client sends a
   * drain request (see {@link parseDrainRequest}), the handler is called with
   * it; once its returned promise resolves, the string 'drained' is sent back
   * on that same client socket. If the handler rejects, nothing is sent back
   * — the preload's own bounded wait is the fallback, so a broken handler
   * degrades to that rather than hanging.
   *
   * The handler serves one request at a time, in arrival order: under
   * `--isolate` each test file's evaluation of the preload sends one, on a
   * socket of its own, and each request's count adds to what the next one
   * must prove. A client that repeats its request while one of its own is
   * queued or being served is answered with that one, and its count is not
   * added again. Requests that arrived before this call were queued, not
   * dropped, and are served from here.
   *
   * A queued request whose client disconnects, or that is still queued when
   * the server closes, is dropped without calling the handler, and
   * `onDropped` is told of it (of one dropped before this call, during it):
   * its count never reaches the handler, so the handler cannot take the
   * requests so far as adding up to the tests that started.
   */
    setDrainHandler(handler: (request: DrainRequest) => Promise<void>, onDropped?: (request: DrainRequest) => void): void {
        const drain = this.drain;
        drain.handler = handler;
        if(onDropped !== undefined) {
            drain.onDropped = onDropped;
            for(const request of drain.dropped.splice(0)) {
                onDropped(request);
            }
        }
        this.serveNextDrainRequest(drain);
    }

    /** Queue a client's drain request (see {@link setDrainHandler}). */
    private handleDrainRequest(ws: WebSocket, request: DrainRequest): void {
        const drain = this.drain;
        if(drain.pending.has(ws)) {
            return;
        }
        drain.pending.add(ws);
        drain.queue.push({ ws, request });
        this.serveNextDrainRequest(drain);
    }

    /**
   * A client that closed is no one to answer: drop its queued (not yet served)
   * request, and report it dropped (see {@link setDrainHandler}). A request
   * being served is left to finish; its mark in `pending` goes when it does.
   */
    private forgetQueuedDrainRequest(ws: WebSocket): void {
        const drain = this.drain;
        const index = drain.queue.findIndex(queued => queued.ws === ws);
        if(index !== -1) {
            const [queued] = drain.queue.splice(index, 1);
            drain.pending.delete(ws);
            reportDropped(drain, queued.request);
        }
    }

    /** Start the handler on the oldest queued request, unless it is busy, not registered yet, or the server closed. */
    private serveNextDrainRequest(drain: DrainState): void {
        const handler = drain.handler;
        if(handler === null || drain.busy || drain.closed) {
            return;
        }
        const next = drain.queue.shift();
        if(next === undefined) {
            return;
        }
        drain.busy = true;
        const answer = (): void => {
            try {
                if(next.ws.readyState === this.webSocketOpenState) {
                    next.ws.send('drained');
                }
            } catch{
                // Ignore send errors - client may have disconnected
            }
        };
        const done = (): void => {
            drain.pending.delete(next.ws);
            drain.busy = false;
            this.serveNextDrainRequest(drain);
        };
        // A rejected handler sends nothing: the preload's bounded wait is the fallback.
        // ast-grep-ignore: no-silent-catch-undefined -- a rejected handler sends nothing (see above)
        void handler(next.request).then(answer).catch(() => undefined).finally(done);
    }

    /**
   * Close the server and all client connections
   */
    async close(): Promise<void> {
        // Forget the run's ready latch and drain state. An instance is not reused:
        // each dry run constructs its own server, with its own token. The old state
        // serves nothing more: a handler call still in flight finishes, and the
        // requests queued behind it are dropped.
        this.readyLatched = false;
        const drain = this.drain;
        drain.closed = true;
        for(const queued of drain.queue) {
            reportDropped(drain, queued.request);
        }
        this.drain = newDrainState();

        // Close all client connections
        for(const client of this.clients) {
            try {
                client.close();
            } catch{
                // Ignore errors
            }
        }
        this.clients.clear();

        // Close WebSocket server
        if(this.wss) {
            await new Promise<void>((resolve) => {
                this.wss!.close(() => resolve());
            });
            this.wss = null;
        }

        // Stop HTTP server
        if(this.httpServer) {
            await new Promise<void>((resolve) => {
                this.httpServer!.close(() => {
                    resolve();
                });
            });
            this.httpServer = null;
        }
    }

    /**
   * Get the number of connected clients
   */
    get clientCount(): number {
        return this.clients.size;
    }
}

import { describe, it, expect, beforeEach, afterEach, mock, jest, spyOn } from 'bun:test';
import {
    InspectorClient,
    InspectorTimeoutError,
    InspectorConnectionError,
    type InspectorEventHandlers,
    type TestInfo,
    type UnexpectedCloseContext,
    type RequestStallInfo
} from '../../src/inspector/index.js';

// Mock WebSocket server for testing
class MockWebSocketServer {
    private handlers = new Map<string, ((data: string) => void)[]>();
    public readyState:   number = WebSocket.CONNECTING;
    public sentMessages: string[] = [];
    /** How many times close() was called. */
    public closeCalls = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock handler accepts any data type
    addEventListener(event: string, handler: (data: any) => void): void {
        if(!this.handlers.has(event)) {
            this.handlers.set(event, []);
        }
        this.handlers.get(event)!.push(handler);
    }

    send(data: string): void {
        this.sentMessages.push(data);
    }

    close(): void {
        this.closeCalls++;
        this.readyState = WebSocket.CLOSED;
        this.emit('close', {});
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock event data can be any type
    emit(event: string, data: any): void {
        const handlers = this.handlers.get(event);
        if(handlers) {
            for(const handler of handlers) {
                handler(data);
            }
        }
    }

    simulateOpen(): void {
        this.readyState = WebSocket.OPEN;
        this.emit('open', {});
    }

    simulateError(): void {
        this.emit('error', {});
    }

    simulateMessage(data: string): void {
        this.emit('message', { data });
    }
}

describe('InspectorClient', () => {
    let mockWs: MockWebSocketServer;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock WebSocket constructor needs flexible typing
    let MockWebSocketConstructor: any;

    beforeEach(() => {
        // Create mock WebSocket instance
        mockWs = new MockWebSocketServer();

        // Create mock WebSocket constructor

        MockWebSocketConstructor = function(_url: string) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- returning mock as WebSocket
            return mockWs as any;
        };
    });

    afterEach(() => {
        // Safety net for fake timers used in nested test bodies below
        jest.useRealTimers();
    });

    describe('constructor', () => {
        it('should create client with default options', () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });
            expect(client).toBeDefined();
        });

        it('should create client with custom handlers', () => {
            const handlers: InspectorEventHandlers = {

                onTestFound: mock(() => {}),

                onTestStart: mock(() => {}),

                onTestEnd: mock(() => {}),

                onError: mock(() => {}),
            };

            const client = new InspectorClient({
                url: 'ws://localhost:6499',
                handlers,

                WebSocketClass: MockWebSocketConstructor,
            });

            expect(client).toBeDefined();
        });
    });

    describe('connect', () => {
        it('should connect successfully', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();

            await expect(connectPromise).resolves.toBeUndefined();
            expect(client.hasClosed).toBe(false);
        });

        // Regression test for the inspector bind/dial address mismatch: bun binds
        // a bare `--inspect=<port>` to ::1 only, while a dial to "localhost"
        // resolves via Node's net.connect fast path to 127.0.0.1, ignoring
        // /etc/hosts — deterministic ECONNREFUSED on hosts with that v4/v6 split
        // (e.g. Docker Desktop for Mac). The fix (process-runner.ts) pins bun's
        // bind host to 127.0.0.1 so its echoed inspector URL, and therefore the
        // URL passed here, is already 127.0.0.1. This client must dial that URL
        // verbatim — no "localhost" normalization/substitution of its own — or a
        // future edit here could silently reintroduce the mismatch.
        it('should dial the exact url passed in options, with no host rewriting', async () => {
            let dialedUrl: string | undefined;
            const CapturingWebSocketConstructor = function(this: unknown, url: string) {
                dialedUrl = url;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock WebSocket constructor returns mock as any
                return mockWs as any;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock constructor needs flexible typing to stand in for the real WebSocket class
            } as any;

            const client = new InspectorClient({
                url:            'ws://127.0.0.1:6499/abc123def456',
                WebSocketClass: CapturingWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            expect(dialedUrl).toBe('ws://127.0.0.1:6499/abc123def456');
        });

        it('should reject on connection timeout', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url:               'ws://localhost:6499',
                    connectionTimeout: 100,

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();

                jest.advanceTimersByTime(150);
                await Promise.resolve();

                const connectError = await connectPromise.catch((e: unknown) => e);
                expect(connectError).toBeInstanceOf(InspectorTimeoutError);
                expect((connectError as InspectorTimeoutError).message).toContain('Connection timeout after 100ms');
            } finally {
                jest.useRealTimers();
            }
        });

        it('should reject on connection error', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateError();

            const connectError = await connectPromise.catch((e: unknown) => e);
            expect(connectError).toBeInstanceOf(InspectorConnectionError);
            expect((connectError as InspectorConnectionError).message).toContain('WebSocket connection failed');
        });

        it('should throw if already connected', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            const connectAgainError = await client.connect().catch((e: unknown) => e);
            expect((connectAgainError as Error).message).toContain('Already connected');
        });
    });

    describe('send', () => {
        it('should send request and receive response', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            const sendPromise = client.send('TestReporter.enable', {});

            // Simulate response

            const sentMessage = JSON.parse(mockWs.sentMessages[0]);
            mockWs.simulateMessage(
                JSON.stringify({

                    id:     sentMessage.id,
                    result: { enabled: true },
                })
            );

            const result = await sendPromise;
            expect(result).toEqual({ enabled: true });
        });

        it('should reject on request timeout', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url:            'ws://localhost:6499',
                    requestTimeout: 100,

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('TestReporter.enable', {});

                jest.advanceTimersByTime(150);
                await Promise.resolve();

                const sendError = await sendPromise.catch((e: unknown) => e);
                expect(sendError).toBeInstanceOf(InspectorTimeoutError);
                expect((sendError as InspectorTimeoutError).message).toContain('Request timeout after 100ms: TestReporter.enable');
            } finally {
                jest.useRealTimers();
            }
        });

        it('should honor a per-call timeout override, not the constructor requestTimeout', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url:            'ws://localhost:6499',
                    requestTimeout: 5000,

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('m', {}, 10_000);
                let rejected = false;
                const settled = sendPromise.catch((e: unknown) => {
                    rejected = true;
                    return e;
                });

                jest.advanceTimersByTime(5000);
                await Promise.resolve();
                await Promise.resolve();
                expect(rejected).toBe(false);

                jest.advanceTimersByTime(5000);
                await Promise.resolve();
                await Promise.resolve();

                const sendError = await settled;
                expect(rejected).toBe(true);
                expect(sendError).toBeInstanceOf(InspectorTimeoutError);
                expect((sendError as InspectorTimeoutError).message).toContain('Request timeout after 10000ms');
            } finally {
                jest.useRealTimers();
            }
        });

        it('should still use the constructor requestTimeout when no per-call override is passed', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url:            'ws://localhost:6499',
                    requestTimeout: 5000,

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('m', {});

                jest.advanceTimersByTime(5000);
                await Promise.resolve();

                const sendError = await sendPromise.catch((e: unknown) => e);
                expect(sendError).toBeInstanceOf(InspectorTimeoutError);
                expect((sendError as InspectorTimeoutError).message).toContain('Request timeout after 5000ms');
            } finally {
                jest.useRealTimers();
            }
        });

        it('should reject with error from server', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            const sendPromise = client.send('InvalidMethod', {});

            // Simulate error response

            const sentMessage = JSON.parse(mockWs.sentMessages[0]);
            mockWs.simulateMessage(
                JSON.stringify({

                    id:    sentMessage.id,
                    error: {
                        code:    -32_601,
                        message: 'Method not found',
                    },
                })
            );

            const sendError = await sendPromise.catch((e: unknown) => e);
            expect((sendError as Error).message).toContain('Inspector error: Method not found');
        });

        it('should throw if not connected', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const sendError = await client.send('TestReporter.enable', {}).catch((e: unknown) => e);
            expect((sendError as Error).message).toContain('WebSocket not connected');
        });
    });

    describe('close', () => {
        it('should close connection', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            await client.close();
            expect(mockWs.readyState).toBe(WebSocket.CLOSED);
        });

        it('should reject pending requests on close', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            const sendPromise = client.send('TestReporter.enable', {});
            await client.close();

            const sendError = await sendPromise.catch((e: unknown) => e);
            expect(sendError).toBeInstanceOf(InspectorConnectionError);
            expect((sendError as InspectorConnectionError).message).toContain('Connection closed');
        });

        it('should be idempotent', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            await client.close();
            // The second close does nothing
            await expect(client.close()).resolves.toBeUndefined();

            expect(mockWs.closeCalls).toBe(1);
            expect(client.hasClosed).toBe(true);
        });

        it('should handle close on unconnected client', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });
            await expect(client.close()).resolves.toBeUndefined();

            expect(mockWs.closeCalls).toBe(0);
            expect(client.hasClosed).toBe(false);
        });
    });

    describe('event handling', () => {
        it('should handle TestReporter.found event', async () => {
            const onTestFound = mock((_test: TestInfo) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onTestFound },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Simulate TestReporter.found event
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                        url:  '/path/to/test.ts',
                        line: 10,
                    },
                })
            );

            expect(onTestFound).toHaveBeenCalledTimes(1);
            expect(onTestFound).toHaveBeenCalledWith({
                id:       1,
                name:     'test1',
                fullName: 'test1',
                bunName:  'test1',
                printed:  'test1',
                type:     'test',
                url:      '/path/to/test.ts',
                line:     10,
            });
        });

        it('should handle TestReporter.start event', async () => {
            const onTestStart = mock((_test: TestInfo) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onTestStart },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // First discover the test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                    },
                })
            );

            // Then start it
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 1 },
                })
            );

            expect(onTestStart).toHaveBeenCalledTimes(1);
            expect(onTestStart).toHaveBeenCalledWith({
                id:       1,
                name:     'test1',
                fullName: 'test1',
                bunName:  'test1',
                printed:  'test1',
                type:     'test',
            });
        });

        it('should handle TestReporter.end event', async () => {
            const onTestEnd = mock((_test: TestInfo) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onTestEnd },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                    },
                })
            );

            // End test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.end',
                    params: {
                        id:      1,
                        status:  'pass',
                        elapsed: 150,
                    },
                })
            );

            expect(onTestEnd).toHaveBeenCalledTimes(1);
            const call = onTestEnd.mock.calls[0][0];
            expect(call.id).toBe(1);
            expect(call.status).toBe('pass');
            expect(call.elapsed).toBe(150);
        });

        it('should call onError for unknown test in start event', async () => {
            const onError = mock((_error: Error) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Start unknown test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 999 },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('unknown test ID: 999');
        });

        it('should call onError for unknown test in end event', async () => {
            const onError = mock((_error: Error) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // End unknown test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.end',
                    params: {
                        id:      888,
                        status:  'pass',
                        elapsed: 100,
                    },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toBe('Test end event for unknown test ID: 888');
        });

        it('should verify exact error message for start event', async () => {
            const onError = mock((_error: Error) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Start unknown test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 777 },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toBe('Test start event for unknown test ID: 777');
        });

        it('reports an unparseable frame to onError as the original SyntaxError, and keeps handling frames', async () => {
            const onError = mock((_error: unknown) => {});
            const onTestFound = mock((_test: TestInfo) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError, onTestFound },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage('{ this is not valid JSON');

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0]).toBeInstanceOf(SyntaxError);

            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 1, name: 't', type: 'test' } }));

            expect(onTestFound).toHaveBeenCalledTimes(1);
        });

        it('wraps a non-Error thrown while handling a frame in an Error carrying its text', async () => {
            const onError = mock((_error: unknown) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: {
                    onError,
                    onTestFound: () => {
                        // The case under test: a handler throwing a non-Error.
                        throw 'handler blew up';
                    },
                },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 1, name: 't', type: 'test' } }));

            expect(onError).toHaveBeenCalledTimes(1);
            const reported = onError.mock.calls[0][0];
            expect(reported).toBeInstanceOf(Error);
            expect((reported as Error).message).toBe('handler blew up');
        });
    });

    describe('test hierarchy', () => {
        it('should build full name with parent chain', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover describe block
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Suite',
                        type: 'describe',
                    },
                })
            );

            // Discover nested describe
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'Nested',
                        type:     'describe',
                        parentId: 1,
                    },
                })
            );

            // Discover test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       3,
                        name:     'test1',
                        type:     'test',
                        parentId: 2,
                    },
                })
            );

            const test = client.getTest(3);
            expect(test?.fullName).toBe('Suite > Nested > test1');
        });

        it('should detect circular references', async () => {
            const onError = mock((_error: Error) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover test with circular parent reference
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Suite',
                        type: 'describe',
                    },
                })
            );

            // Create circular reference
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'test1',
                        type:     'test',
                        parentId: 2, // Self-reference
                    },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('Circular reference detected');
        });

        it('should detect circular references in parent chains', async () => {
            const onError = mock((_error: Error) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Create chain: 1 -> 2
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Suite1',
                        type: 'describe',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'Suite2',
                        type:     'describe',
                        parentId: 1,
                    },
                })
            );

            // Create circular chain: 3 -> 1 (which points to 2, which is parent of 1)
            // This simulates a scenario where building fullName for test 3 would encounter id 3 again
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       3,
                        name:     'test1',
                        type:     'test',
                        parentId: 3, // Points to itself through chain
                    },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('Circular reference detected');
            expect(onError.mock.calls[0][0].message).toContain('3');
        });

        it('should build name when parent is undefined', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Test without parentId
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'RootTest',
                        type: 'test',
                        // No parentId
                    },
                })
            );

            const test = client.getTest(1);
            expect(test?.fullName).toBe('RootTest');
        });

        it('should stop building name when parent not found', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover test with parentId that doesn't exist yet
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'test1',
                        type:     'test',
                        parentId: 99, // Parent doesn't exist
                    },
                })
            );

            const test = client.getTest(2);
            // Should just return the test name since parent wasn't found
            expect(test?.fullName).toBe('test1');
        });

        it('should continue building name until parent is undefined', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Create chain with no parentId at root
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Root',
                        type: 'describe',
                        // No parentId - this terminates the chain
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'Child',
                        type:     'describe',
                        parentId: 1,
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       3,
                        name:     'test',
                        type:     'test',
                        parentId: 2,
                    },
                })
            );

            const test = client.getTest(3);
            expect(test?.fullName).toBe('Root > Child > test');
        });

        it('should track execution order for tests only', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover describe
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Suite',
                        type: 'describe',
                    },
                })
            );

            // Discover two tests
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'test1',
                        type:     'test',
                        parentId: 1,
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       3,
                        name:     'test2',
                        type:     'test',
                        parentId: 1,
                    },
                })
            );

            // Start describe (should not be tracked)
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 1 },
                })
            );

            // Start tests
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 2 },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 3 },
                })
            );

            const executionOrder = client.getExecutionOrder();
            expect(executionOrder).toEqual([2, 3]);
        });
    });

    describe('bunName', () => {
        it('should join nested describe and test titles with a single space (fullName stays " > "-joined)', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Suite',
                        type: 'describe',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'Nested',
                        type:     'describe',
                        parentId: 1,
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       3,
                        name:     'test1',
                        type:     'test',
                        parentId: 2,
                    },
                })
            );

            const test = client.getTest(3);
            expect(test?.bunName).toBe('Suite Nested test1');
            expect(test?.fullName).toBe('Suite > Nested > test1');
        });

        it('should preserve exactly 3 spaces for padded titles (no per-level trim)', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'outer ',
                        type: 'describe',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     ' inner test',
                        type:     'test',
                        parentId: 1,
                    },
                })
            );

            const test = client.getTest(2);
            expect(test?.bunName).toBe('outer   inner test');
            expect(test?.fullName).toBe('outer  >  inner test');
        });

        it('should preserve a literal " > " substring in a leaf title verbatim', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'createContextBuilder loading methods',
                        type: 'describe',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'should call listMessages with CleanInbox when unread > 0',
                        type:     'test',
                        parentId: 1,
                    },
                })
            );

            const test = client.getTest(2);
            expect(test?.bunName).toBe('createContextBuilder loading methods should call listMessages with CleanInbox when unread > 0');
            expect(test?.fullName).toBe('createContextBuilder loading methods > should call listMessages with CleanInbox when unread > 0');
        });

        it('should preserve a literal " > " substring in a describe name verbatim', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Suite > with arrow in name',
                        type: 'describe',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'works',
                        type:     'test',
                        parentId: 1,
                    },
                })
            );

            const test = client.getTest(2);
            expect(test?.bunName).toBe('Suite > with arrow in name works');
            expect(test?.fullName).toBe('Suite > with arrow in name > works');
        });

        it('should preserve a tab character in a title raw (no control-char substitution)', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'Suite',
                        type: 'describe',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       2,
                        name:     'has\ttab',
                        type:     'test',
                        parentId: 1,
                    },
                })
            );

            const test = client.getTest(2);
            expect(test?.bunName).toBe('Suite has\ttab');
            expect(test?.fullName).toBe('Suite > has\ttab');
        });

        it.each([
            ['a title', 'Suite', { fullName: 'Suite > t', bunName: 'Suite t', printed: 'Suite > t' }],
            ['an empty title', undefined, { fullName: ' > t', bunName: ' t', printed: 't' }],
            ['no title', '(unnamed)', { fullName: '(unnamed) > t', bunName: 't', printed: 't' }],
        ])('names a test in a describe block with %s as bun matches and prints it', async (_what, name, names) => {
            const client = new InspectorClient({ url: 'ws://localhost:6499', handlers: {}, WebSocketClass: MockWebSocketConstructor });
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;
            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 1, name, type: 'describe' } }));
            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 2, name: 't', type: 'test', parentId: 1 } }));

            expect(client.getTests().find(({ id }) => id === 2)).toMatchObject(names);
        });

        it.each([
            ['at the top level', undefined, { fullName: '(unnamed)', bunName: '', printed: '' }, undefined],
            ['in a describe block', 1, { fullName: 'Suite > (unnamed)', bunName: 'Suite ', printed: 'Suite > ' }, undefined],
            ['that is missing', undefined, { fullName: '(unnamed)', bunName: '(unnamed)', printed: '(unnamed)' }, '(unnamed)'],
        ])('names a test with an empty title %s', async (_where, parentId, names, name) => {
            const client = new InspectorClient({ url: 'ws://localhost:6499', handlers: {}, WebSocketClass: MockWebSocketConstructor });
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;
            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 1, name: 'Suite', type: 'describe' } }));
            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 2, name, type: 'test', parentId } }));

            expect(client.getTests().find(({ id }) => id === 2)).toMatchObject({ name: name ?? '', ...names });
        });

        it('should set bunName equal to name (verbatim) for a root-level test', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'RootTest',
                        type: 'test',
                        // No parentId
                    },
                })
            );

            const test = client.getTest(1);
            expect(test?.bunName).toBe('RootTest');
            expect(test?.fullName).toBe('RootTest');
        });
    });

    describe('getters', () => {
        it('should return all tests', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   2,
                        name: 'test2',
                        type: 'test',
                    },
                })
            );

            const tests = client.getTests();
            expect(tests).toHaveLength(2);
            expect(tests[0].name).toBe('test1');
            expect(tests[1].name).toBe('test2');
        });

        it('should return specific test by ID', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   42,
                        name: 'test42',
                        type: 'test',
                    },
                })
            );

            const test = client.getTest(42);
            expect(test).toBeDefined();
            expect(test?.name).toBe('test42');
        });

        it('should return undefined for unknown test ID', () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });
            const test = client.getTest(999);
            expect(test).toBeUndefined();
        });
    });

    describe('connection close handling', () => {
        it('should reject pending requests on unexpected close', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            const sendPromise = client.send('TestReporter.enable', {});

            // Simulate unexpected close
            mockWs.close();

            const sendError = await sendPromise.catch((e: unknown) => e);
            expect(sendError).toBeInstanceOf(InspectorConnectionError);
            expect((sendError as InspectorConnectionError).message).toContain('Connection closed unexpectedly');
        });

        it('should handle close event while isClosing is true', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Start closing
            const closePromise = client.close();

            // Simulate close event during close operation
            mockWs.close();

            await closePromise;

            // Verify no errors thrown
            expect(mockWs.readyState).toBe(WebSocket.CLOSED);
        });

        it('should not process close if already closing', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            const sendPromise = client.send('TestReporter.enable', {});

            // Start explicit close
            const closePromise = client.close();

            // Simulate close event during close operation - this should be ignored
            mockWs.close();

            await closePromise;

            // Request should be rejected with "Connection closed" not "Connection closed unexpectedly"
            const sendError = await sendPromise.catch((e: unknown) => e);
            expect(sendError).toBeInstanceOf(InspectorConnectionError);
            expect((sendError as InspectorConnectionError).message).toContain('Connection closed');
        });
    });

    describe('method return values', () => {
        it('should return copy of execution order', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover and start a test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                    },
                })
            );

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 1 },
                })
            );

            const order1 = client.getExecutionOrder();
            const order2 = client.getExecutionOrder();

            // Should return copies, not the same array
            expect(order1).not.toBe(order2);
            expect(order1).toEqual(order2);
            expect(order1).toEqual([1]);

            // Modifying returned array should not affect internal state
            order1.push(999);
            const order3 = client.getExecutionOrder();
            expect(order3).toEqual([1]);
        });

        it('should return copy of tests array', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                    },
                })
            );

            const tests1 = client.getTests();
            const tests2 = client.getTests();

            // Arrays should be different instances but have same content
            expect(tests1).not.toBe(tests2);
            expect(tests1.length).toBe(tests2.length);
            expect(tests1[0].id).toBe(tests2[0].id);
        });
    });

    describe('error class names', () => {
        it('should have InspectorTimeoutError as error name', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url:               'ws://localhost:6499',
                    connectionTimeout: 100,

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();

                jest.advanceTimersByTime(150);
                await Promise.resolve();

                const result = await connectPromise.catch((e: unknown) => e);
                expect(result).toBeInstanceOf(InspectorTimeoutError);
                expect((result as Error).name).toBe('InspectorTimeoutError');
            } finally {
                jest.useRealTimers();
            }
        });

        it('should have InspectorConnectionError as error name', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateError();

            const result = await connectPromise.catch((e: unknown) => e);
            expect(result).toBeInstanceOf(InspectorConnectionError);
            expect((result as Error).name).toBe('InspectorConnectionError');
        });
    });

    describe('connection timeout cleanup', () => {
        it('should close WebSocket and set to null on timeout', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url:               'ws://localhost:6499',
                    connectionTimeout: 10,

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();

                // Save reference to the mockWs before it might get replaced
                const wsInstance = mockWs;

                jest.advanceTimersByTime(20);
                await Promise.resolve();

                // Catch the rejection immediately to prevent unhandled error

                const result = await connectPromise.catch(e => e);

                expect(result).toBeInstanceOf(InspectorTimeoutError);

                expect(result.message).toContain('Connection timeout after 10ms');

                // Verify WebSocket was closed and nulled
                expect(wsInstance.readyState).toBe(WebSocket.CLOSED);
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('WebSocket readyState checks', () => {
        it('should throw when WebSocket is CONNECTING', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            // Start connection but don't open
            const connectPromise = client.connect();

            // Try to send while still connecting

            const sendError1 = await client.send('TestReporter.enable', {}).catch((e: unknown) => e);
            expect((sendError1 as Error).message).toContain('WebSocket not connected');

            // Clean up
            mockWs.simulateOpen();
            await connectPromise;
            await client.close();
        });

        it('should throw when WebSocket is CLOSED', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Close and try to send
            await client.close();

            const sendError2 = await client.send('TestReporter.enable', {}).catch((e: unknown) => e);
            expect((sendError2 as Error).message).toContain('WebSocket not connected');
        });
    });

    describe('message ID increment', () => {
        it('should increment messageId for each request', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Send multiple requests (catching to prevent unhandled rejections)

            const p1 = client.send('Method1', {}).catch(() => {});

            const p2 = client.send('Method2', {}).catch(() => {});

            const p3 = client.send('Method3', {}).catch(() => {});

            // Verify message IDs are incrementing
            expect(mockWs.sentMessages.length).toBe(3);

            const msg1 = JSON.parse(mockWs.sentMessages[0]);

            const msg2 = JSON.parse(mockWs.sentMessages[1]);

            const msg3 = JSON.parse(mockWs.sentMessages[2]);

            expect(msg2.id).toBe(msg1.id + 1);

            expect(msg3.id).toBe(msg2.id + 1);

            // Close the client (which will reject the pending requests)
            await client.close();

            // Wait for promises to settle
            await Promise.all([p1, p2, p3]);
        });
    });

    describe('close method edge cases', () => {
        it('should only close WebSocket when in OPEN or CONNECTING state', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Manually set to a closed state before calling close
            // eslint-disable-next-line eslint-core/require-atomic-updates -- mockWs is a test mock; no concurrent access
            mockWs.readyState = WebSocket.CLOSED;
            await expect(client.close()).resolves.toBeUndefined();

            // The socket is not closed a second time
            expect(mockWs.closeCalls).toBe(0);
            expect(client.hasClosed).toBe(true);
        });

        it('should return early when ws is null', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            // Close without ever connecting
            await expect(client.close()).resolves.toBeUndefined();

            expect(mockWs.closeCalls).toBe(0);
            expect(client.hasClosed).toBe(false);
        });

        it('should set isClosing flag to prevent duplicate close handling', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Call close twice simultaneously
            const close1 = client.close();
            const close2 = client.close();

            await expect(Promise.all([close1, close2])).resolves.toEqual([undefined, undefined]);

            // Only the first close reaches the socket
            expect(mockWs.closeCalls).toBe(1);
        });
    });

    describe('error handling edge cases', () => {
        it('should update testInfo when error is present in end event', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                    },
                })
            );

            // End test with error
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.end',
                    params: {
                        id:      1,
                        status:  'fail',
                        elapsed: 100,
                        error:   {
                            message: 'Test failed',
                            stack:   'at line 1',
                        },
                    },
                })
            );

            const test = client.getTest(1);
            expect(test?.error).toBeDefined();
            expect(test?.error?.message).toBe('Test failed');
        });

        it('should update testInfo without error when not present', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover test
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'test1',
                        type: 'test',
                    },
                })
            );

            // End test without error
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.end',
                    params: {
                        id:      1,
                        status:  'pass',
                        elapsed: 100,
                    },
                })
            );

            const test = client.getTest(1);
            expect(test?.error).toBeUndefined();
        });
    });

    describe('buildFullName edge cases', () => {
        it('should return just name when parentId is undefined', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Discover test with no parent
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:   1,
                        name: 'RootTest',
                        type: 'test',
                        // parentId is undefined
                    },
                })
            );

            const test = client.getTest(1);
            expect(test?.fullName).toBe('RootTest');
        });

        it('should include specific circular reference IDs in error message', async () => {
            const onError = mock((_error: Error) => {});

            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Create circular reference with specific IDs
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: {
                        id:       5,
                        name:     'CircularTest',
                        type:     'test',
                        parentId: 5, // Points to itself
                    },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            const errorMessage = onError.mock.calls[0][0].message;
            expect(errorMessage).toContain('5 -> 5');
            expect(errorMessage).toContain('Circular reference detected');
        });
    });

    describe('handleClose edge cases', () => {
        it('should return early when isClosing is true', async () => {
            const onUnexpectedClose = mock((_ctx: UnexpectedCloseContext) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onUnexpectedClose },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Start explicit close (sets isClosing = true)
            const closePromise = client.close();

            // The close event handler should return early since isClosing = true
            mockWs.close();

            await expect(closePromise).resolves.toBeUndefined();

            // Neither close event counts as unexpected
            expect(onUnexpectedClose).not.toHaveBeenCalled();
            expect(client.wasClosedUnexpectedly).toBe(false);
        });

        it('calls onUnexpectedClose exactly once with the expected context when the socket closes with no prior close()/expectClose()', async () => {
            const onUnexpectedClose = mock((_ctx: UnexpectedCloseContext) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onUnexpectedClose },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.close();

            expect(onUnexpectedClose).toHaveBeenCalledTimes(1);
            expect(onUnexpectedClose).toHaveBeenCalledWith({
                wsClosed:               true, closeExpected:          false, isClosing:              false,
                closeCode:              undefined, closeReason:            undefined, closeWasClean:          undefined,
                msFromLastFrameToClose: expect.any(Number),
            });
        });

        it('calls onUnexpectedClose with the WebSocket close code/reason/wasClean when the socket close event carries them', async () => {
            const onUnexpectedClose = mock((_ctx: UnexpectedCloseContext) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onUnexpectedClose },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Simulate the Bun idleTimeout:0 ping-cycle bug's abnormal-closure shape
            // directly (rather than via mockWs.close(), which emits {}) — see
            // INSPECTOR-PRODUCER-LOSS.md.
            mockWs.emit('close', { code: 1006, reason: 'ERR_WEBSOCKET_TIMEOUT', wasClean: false });

            expect(onUnexpectedClose).toHaveBeenCalledTimes(1);
            expect(onUnexpectedClose).toHaveBeenCalledWith({
                wsClosed:               true, closeExpected:          false, isClosing:              false,
                closeCode:              1006, closeReason:            'ERR_WEBSOCKET_TIMEOUT', closeWasClean:          false,
                msFromLastFrameToClose: expect.any(Number),
            });
        });

        it('does NOT call onUnexpectedClose after an explicit close()', async () => {
            const onUnexpectedClose = mock((_ctx: { wsClosed: boolean, closeExpected: boolean, isClosing: boolean }) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onUnexpectedClose },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            const closePromise = client.close();
            mockWs.close();
            await closePromise;

            expect(onUnexpectedClose).not.toHaveBeenCalled();
        });

        it('does NOT call onUnexpectedClose after expectClose()', async () => {
            const onUnexpectedClose = mock((_ctx: { wsClosed: boolean, closeExpected: boolean, isClosing: boolean }) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onUnexpectedClose },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            client.expectClose();
            mockWs.close();

            expect(onUnexpectedClose).not.toHaveBeenCalled();
        });

        it('does not throw when no onUnexpectedClose handler is registered and the socket closes unexpectedly', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            expect(() => mockWs.close()).not.toThrow();
        });
    });

    describe('send error handling', () => {
        it('should handle non-Error exceptions during send', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // Mock send to throw a non-Error
            mockWs.send = () => {
                throw 'string error';
            };

            const sendError = await client.send('TestReporter.enable', {}).catch((e: unknown) => e);
            expect(String(sendError)).toContain('string error');
        });
    });

    describe('mutation-specific tests', () => {
        describe('line 222: isClosing BooleanLiteral mutation', () => {
            it('should prevent handleClose from running when close() is called explicitly', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Track rejection error messages to ensure they're from close(), not handleClose()
                const rejectionErrors: string[] = [];

                const sendPromise1 = client.send('TestReporter.enable', {}).catch((e: Error) => {
                    rejectionErrors.push(e.message);
                });

                const sendPromise2 = client.send('TestReporter.start', {}).catch((e: Error) => {
                    rejectionErrors.push(e.message);
                });

                // Call close() which MUST set isClosing to true
                await client.close();

                // Simulate the close event that happens after close() is called
                mockWs.close();

                // Wait for all rejections to complete
                await Promise.all([sendPromise1, sendPromise2]);

                // CRITICAL: All rejections must be "Connection closed" not "Connection closed unexpectedly"
                // If isClosing were false (mutation), handleClose would run and reject with "unexpectedly"
                expect(rejectionErrors).toHaveLength(2);
                expect(rejectionErrors[0]).toBe('Connection closed');
                expect(rejectionErrors[1]).toBe('Connection closed');
                expect(rejectionErrors[0]).not.toContain('unexpectedly');
                expect(rejectionErrors[1]).not.toContain('unexpectedly');
            });

            it('should set isClosing to true when close() is called', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Add a pending request
                const sendPromise = client.send('TestReporter.enable', {});

                // Call close() which should set isClosing to true
                await client.close();

                // Verify the request was rejected with "Connection closed" not "Connection closed unexpectedly"
                const sendError = await sendPromise.catch((e: unknown) => e);
                expect(sendError).toBeInstanceOf(InspectorConnectionError);
                expect((sendError as InspectorConnectionError).message).toContain('Connection closed');
                // If isClosing was false instead of true, handleClose would trigger and reject with "Connection closed unexpectedly"
            });
        });

        describe('line 233: ConditionalExpression readyState check mutation', () => {
            it('MUST call ws.close() when readyState is OPEN or CONNECTING', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Track if close was called
                let closeCalled = false;
                const originalClose = mockWs.close.bind(mockWs);
                mockWs.close = () => {
                    closeCalled = true;
                    originalClose();
                };

                // Verify WebSocket is OPEN
                expect(mockWs.readyState).toBe(WebSocket.OPEN);

                // Close MUST call ws.close() because readyState is OPEN
                await client.close();

                // CRITICAL: If the condition were false, ws.close() would never be called
                expect(closeCalled).toBe(true);
                expect(mockWs.readyState).toBe(WebSocket.CLOSED);
            });

            it('should close WebSocket when readyState is OPEN', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Verify WebSocket is OPEN
                expect(mockWs.readyState).toBe(WebSocket.OPEN);

                // Close should call ws.close()
                await client.close();
                expect(mockWs.readyState).toBe(WebSocket.CLOSED);
            });

            it('should close WebSocket when readyState is CONNECTING', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                // Start connection but keep it in CONNECTING state
                const connectPromise = client.connect();

                // At this point, readyState should be CONNECTING
                expect(mockWs.readyState).toBe(WebSocket.CONNECTING);

                // Close should still call ws.close() for CONNECTING state
                const closePromise = client.close();

                // Simulate the close event
                mockWs.readyState = WebSocket.CLOSED;
                mockWs.emit('close', {});

                await closePromise;
                expect(mockWs.readyState).toBe(WebSocket.CLOSED);

                // Clean up connection attempt
                mockWs.simulateOpen();

                await connectPromise.catch(() => {});
            });

            it('should NOT close WebSocket when readyState is CLOSED', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Manually set WebSocket to CLOSED before calling close
                // eslint-disable-next-line eslint-core/require-atomic-updates -- mockWs is a test mock; no concurrent access
                mockWs.readyState = WebSocket.CLOSED;

                // Track if close was called
                let closeWasCalled = false;
                const originalClose = mockWs.close.bind(mockWs);
                mockWs.close = () => {
                    closeWasCalled = true;
                    originalClose();
                };

                await client.close();

                // close() should not have been called since readyState was CLOSED
                expect(closeWasCalled).toBe(false);
            });

            it('should NOT close WebSocket when readyState is CLOSING', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Manually set WebSocket to CLOSING
                // eslint-disable-next-line eslint-core/require-atomic-updates -- mockWs is a test mock; no concurrent access
                mockWs.readyState = WebSocket.CLOSING;

                // Track if close was called
                let closeWasCalled = false;
                const originalClose = mockWs.close.bind(mockWs);
                mockWs.close = () => {
                    closeWasCalled = true;
                    originalClose();
                };

                await client.close();

                // close() should not have been called since readyState was CLOSING
                expect(closeWasCalled).toBe(false);
            });
        });

        describe('line 353: error assignment check', () => {
            it('should NOT assign error when params.error is undefined', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Discover test
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:   1,
                            name: 'test1',
                            type: 'test',
                        },
                    })
                );

                // End test without error (params.error is undefined)
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.end',
                        params: {
                            id:      1,
                            status:  'pass',
                            elapsed: 100,
                            // No error field
                        },
                    })
                );

                const test = client.getTest(1);
                // If the mutation "always true" were active, error would be assigned even when undefined
                expect(test?.error).toBeUndefined();
                expect('error' in (test ?? {})).toBe(false);
            });

            it('should assign error when params.error is present', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Discover test
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:   1,
                            name: 'test1',
                            type: 'test',
                        },
                    })
                );

                // End test with error
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.end',
                        params: {
                            id:      1,
                            status:  'fail',
                            elapsed: 100,
                            error:   {
                                message: 'Test failed',
                            },
                        },
                    })
                );

                const test = client.getTest(1);
                expect(test?.error).toBeDefined();
                expect(test?.error?.message).toBe('Test failed');
            });
        });

        describe('line 367: BlockStatement and ConditionalExpression parentId mutations', () => {
            it('MUST return early when parentId is undefined without building hierarchy', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Discover test with no parent (parentId is undefined)
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:   1,
                            name: 'StandaloneTest',
                            type: 'test',
                            // parentId is undefined - should NOT attempt to build hierarchy
                        },
                    })
                );

                const test = client.getTest(1);
                // CRITICAL: Must be exactly the name with no separators
                // If the condition were false or block removed, it would attempt hierarchy building
                // and might produce different results or fail
                expect(test?.fullName).toBe('StandaloneTest');
                expect(test?.fullName).not.toContain('>');
            });

            it('should return just name when parentId is undefined', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Discover test with no parent (parentId is undefined)
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:   1,
                            name: 'StandaloneTest',
                            type: 'test',
                            // parentId is undefined
                        },
                    })
                );

                const test = client.getTest(1);
                // Should return just the name, not attempt to build hierarchy
                expect(test?.fullName).toBe('StandaloneTest');
                // If the mutation "false" or "block removal" were active, it would try to build hierarchy
            });

            it('should build hierarchy when parentId is defined (even if 0)', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Create parent with id 0
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:   0,
                            name: 'ParentSuite',
                            type: 'describe',
                        },
                    })
                );

                // Child with parentId: 0 (falsy but not undefined)
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:       1,
                            name:     'ChildTest',
                            type:     'test',
                            parentId: 0,
                        },
                    })
                );

                const test = client.getTest(1);
                // Should build full hierarchy since parentId is 0 (not undefined)
                expect(test?.fullName).toBe('ParentSuite > ChildTest');
            });
        });

        describe('line 379: StringLiteral error message mutation', () => {
            it('MUST include non-empty descriptive error message for circular reference', async () => {
                const onError = mock((_error: Error) => {});

                const client = new InspectorClient({
                    url:      'ws://localhost:6499',
                    handlers: { onError },

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Create circular reference
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:       42,
                            name:     'CircularTest',
                            type:     'test',
                            parentId: 42, // Self-reference
                        },
                    })
                );

                expect(onError).toHaveBeenCalledTimes(1);
                const errorMessage = onError.mock.calls[0][0].message;

                // CRITICAL: Error message MUST NOT be empty string
                expect(errorMessage).not.toBe('');
                expect(errorMessage.length).toBeGreaterThan(0);

                // Must contain the exact text from line 379
                expect(errorMessage).toContain('Circular reference detected in test hierarchy:');
                expect(errorMessage).toContain('42 -> 42');

                // If mutated to empty string, these would all fail
                expect(errorMessage).toMatch(/Circular reference detected/);
            });

            it('should include exact circular reference error message', async () => {
                const onError = mock((_error: Error) => {});

                const client = new InspectorClient({
                    url:      'ws://localhost:6499',
                    handlers: { onError },

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                // Create circular reference
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: {
                            id:       42,
                            name:     'CircularTest',
                            type:     'test',
                            parentId: 42, // Self-reference
                        },
                    })
                );

                expect(onError).toHaveBeenCalledTimes(1);
                const errorMessage = onError.mock.calls[0][0].message;
                // Test for exact string from line 379
                expect(errorMessage).toContain('Circular reference detected in test hierarchy:');
                expect(errorMessage).toContain('42 -> 42');
            });
        });

        describe('line 402: BlockStatement and ConditionalExpression handleClose mutations', () => {
            it('MUST distinguish between expected and unexpected close via isClosing flag', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('TestReporter.enable', {});

                // Simulate unexpected close (isClosing is false)
                mockWs.close();

                // CRITICAL: Must reject with "unexpectedly" because isClosing is false
                // If the condition were false or block removed, it would not return early
                // and would always process the close (even when expected)
                const sendError = await sendPromise.catch((e: unknown) => e);
                expect((sendError as Error).message).toContain('Connection closed unexpectedly');

                // The error message MUST contain "unexpectedly" to prove handleClose ran
                expect((sendError as Error).message).toContain('unexpectedly');
            });

            it('should handle unexpected close when isClosing is false', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('TestReporter.enable', {});

                // Simulate unexpected close (isClosing is false)
                mockWs.close();

                // Should reject with "Connection closed unexpectedly"
                const sendError = await sendPromise.catch((e: unknown) => e);
                expect((sendError as Error).message).toContain('Connection closed unexpectedly');
            });

            it('should NOT process close handler when isClosing is true', async () => {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('TestReporter.enable', {});

                // Explicitly close (sets isClosing to true)
                const closePromise = client.close();

                // Simulate close event - should be ignored because isClosing is true
                mockWs.close();

                await closePromise;

                // Should reject with "Connection closed" not "Connection closed unexpectedly"
                // This verifies that handleClose returned early when isClosing was true
                const sendError = await sendPromise.catch((e: unknown) => e);
                expect((sendError as Error).message).toContain('Connection closed');
                expect((sendError as Error).message).not.toContain('Connection closed unexpectedly');
            });
        });
    });

    // expectClose()/waitForClose() let the runner drain the inspector socket before
    // snapshotting; wasClosedUnexpectedly flags a close that wasn't preceded by
    // expectClose(), which the runner's dry-run completeness gate treats as corroborating
    // context for a possibly-truncated inspector event stream.
    describe('expectClose / waitForClose / wasClosedUnexpectedly', () => {
        it('does not set wasClosedUnexpectedly when expectClose() is called before any close event', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            client.expectClose();
            mockWs.close();

            expect(client.wasClosedUnexpectedly).toBe(false);
        });

        it('sets wasClosedUnexpectedly when the socket closes with neither isClosing nor closeExpected set', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            expect(client.wasClosedUnexpectedly).toBe(false);

            // The incident shape: the WS dies mid-run before the runner has any idea
            // the run is over (neither close() nor expectClose() has run yet).
            mockWs.close();

            expect(client.wasClosedUnexpectedly).toBe(true);
        });

        it('waitForClose() resolves immediately when the socket is already closed, with no timer left dangling', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                mockWs.close();

                let resolved = false;
                const waitPromise = client.waitForClose(1000).then(() => {
                    resolved = true;
                    return resolved;
                });
                // No fake-timer advance at all: if a timer were created, this would hang.
                await waitPromise;
                expect(resolved).toBe(true);
                // No pending timers were ever scheduled by the immediate-resolve path.
                expect(jest.getTimerCount()).toBe(0);
            } finally {
                jest.useRealTimers();
            }
        });

        it('waitForClose(timeoutMs) resolves via the close event before the timeout fires, and clears the pending timer', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                let resolved = false;
                const waitPromise = client.waitForClose(1000).then(() => {
                    resolved = true;
                    return resolved;
                });

                // Timer is pending until the close event arrives.
                expect(jest.getTimerCount()).toBeGreaterThan(0);

                mockWs.close();
                await waitPromise;

                expect(resolved).toBe(true);
                // The timer scheduled for the timeout path must have been cleared —
                // no leaked timer once the close event has already resolved us.
                expect(jest.getTimerCount()).toBe(0);
            } finally {
                jest.useRealTimers();
            }
        });

        it('waitForClose(timeoutMs) resolves via the timeout when no close event ever arrives', async () => {
            jest.useFakeTimers();
            try {
                const client = new InspectorClient({
                    url: 'ws://localhost:6499',

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                let resolved = false;
                const waitPromise = client.waitForClose(1000).then(() => {
                    resolved = true;
                    return resolved;
                });

                expect(resolved).toBe(false);
                jest.advanceTimersByTime(1000);
                await waitPromise;
                expect(resolved).toBe(true);
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('onError handler regression guard (inspector errors must be logged, not swallowed)', () => {
        it('invokes a real onError handler for "Test start event for unknown test ID"', async () => {
            const onError = mock((_e: Error) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 999 },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('Test start event for unknown test ID: 999');
        });

        it('invokes a real onError handler for a circular hierarchy reference', async () => {
            const onError = mock((_e: Error) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: { id: 7, name: 'circular', type: 'test', parentId: 7 },
                })
            );

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('Circular reference detected in test hierarchy:');
        });

        it('names every id walked before the cycle closed, in walk order, in the circular-reference error', async () => {
            const onError = mock((_e: Error) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            // 1's parent (3) is not known yet, so 1 is recorded without a walk; 3 -> 1 -> 3 then closes a cycle.
            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 1, name: 'one', type: 'describe', parentId: 3 } }));
            mockWs.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id: 3, name: 'three', type: 'test', parentId: 1 } }));

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toBe('Circular reference detected in test hierarchy: 3 -> 1 -> 3');
        });

        it('invokes a real onError handler for a WebSocket error event', async () => {
            const onError = mock((_e: Error) => {});
            const client = new InspectorClient({
                url:      'ws://localhost:6499',
                handlers: { onError },

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.simulateError();

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].message).toContain('WebSocket connection failed');
        });
    });

    describe('getMsSinceLastFrame', () => {
        it('tracks elapsed time since open, since the last valid message, and since a malformed message (stamped before parse)', async () => {
            let fakeNow = 1000;
            const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
            try {
                const onError = mock((_e: Error) => {});
                const client = new InspectorClient({
                    url:      'ws://localhost:6499',
                    handlers: { onError },

                    WebSocketClass: MockWebSocketConstructor,
                });

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                fakeNow = 1500;
                expect(client.getMsSinceLastFrame()).toBe(500);

                fakeNow = 1600;
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: { id: 1, name: 'test1', type: 'test' },
                    })
                );
                fakeNow = 1700;
                expect(client.getMsSinceLastFrame()).toBe(100);

                fakeNow = 2000;
                mockWs.simulateMessage('{ this is not valid JSON');
                expect(onError).toHaveBeenCalledTimes(1);

                fakeNow = 2050;
                expect(client.getMsSinceLastFrame()).toBe(50);
            } finally {
                dateNowSpy.mockRestore();
            }
        });
    });

    describe('getFoundIdGaps', () => {
        const found = (id: number): void => {
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: { id, name: `test${id}`, type: 'test' },
                })
            );
        };

        const makeClient = (): InspectorClient => new InspectorClient({
            url: 'ws://localhost:6499',

            WebSocketClass: MockWebSocketConstructor,
        });

        it('returns [] when no found events have been received', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            expect(client.getFoundIdGaps()).toEqual([]);
        });

        it('returns [] for a contiguous run of ids', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(1);
            found(2);
            found(3);
            expect(client.getFoundIdGaps()).toEqual([]);
        });

        it('returns the missing id in the middle of the range', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(1);
            found(3);
            expect(client.getFoundIdGaps()).toEqual([2]);
        });

        it('returns [] when only a single id has been found (window starts at min, not 1)', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(5);
            expect(client.getFoundIdGaps()).toEqual([]);
        });

        it('returns all missing ids between a non-1 min and max', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(5);
            found(9);
            expect(client.getFoundIdGaps()).toEqual([6, 7, 8]);
        });

        it('returns the single gap regardless of delivery order', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(2);
            found(4);
            expect(client.getFoundIdGaps()).toEqual([3]);
        });

        it('handles out-of-order delivery correctly (min/max loop boundary)', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(3);
            found(1);
            found(2);
            expect(client.getFoundIdGaps()).toEqual([]);
        });
    });

    describe('getEventCounts', () => {
        it('starts at zero and increments per-kind, including counting a start for an unknown id (counter precedes the early return)', async () => {
            const client = new InspectorClient({
                url: 'ws://localhost:6499',

                WebSocketClass: MockWebSocketConstructor,
            });

            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            expect(client.getEventCounts()).toEqual({ found: 0, start: 0, end: 0 });

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: { id: 1, name: 'test1', type: 'test' },
                })
            );
            expect(client.getEventCounts()).toEqual({ found: 1, start: 0, end: 0 });

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 1 },
                })
            );
            expect(client.getEventCounts()).toEqual({ found: 1, start: 1, end: 0 });

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.end',
                    params: { id: 1, status: 'pass', elapsed: 10 },
                })
            );
            expect(client.getEventCounts()).toEqual({ found: 1, start: 1, end: 1 });

            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: { id: 2, name: 'test2', type: 'test' },
                })
            );
            expect(client.getEventCounts()).toEqual({ found: 2, start: 1, end: 1 });

            // Start for an unknown id: still increments startCount even though
            // handleTestStart early-returns after the counter bump.
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.start',
                    params: { id: 999 },
                })
            );
            expect(client.getEventCounts()).toEqual({ found: 2, start: 2, end: 1 });
        });
    });

    describe('getCloseInfo', () => {
        const makeClient = (handlers?: InspectorEventHandlers): InspectorClient => new InspectorClient({
            url: 'ws://localhost:6499',
            handlers,

            WebSocketClass: MockWebSocketConstructor,
        });

        it('returns all-undefined fields before any close event', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            expect(client.getCloseInfo()).toEqual({
                code: undefined, reason: undefined, wasClean: undefined, msFromLastFrameToClose: undefined,
            });
        });

        it('captures code/reason/wasClean from the close event', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.emit('close', { code: 1000, reason: 'normal closure', wasClean: true });

            expect(client.getCloseInfo()).toEqual({
                code: 1000, reason: 'normal closure', wasClean: true, msFromLastFrameToClose: expect.any(Number),
            });
        });

        it('computes msFromLastFrameToClose relative to the last received frame, not connection start', async () => {
            let fakeNow = 1000;
            const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
            try {
                const client = makeClient();
                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                fakeNow = 1500;
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: { id: 1, name: 'test1', type: 'test' },
                    })
                );

                fakeNow = 1800;
                mockWs.emit('close', { code: 1006, reason: '', wasClean: false });

                expect(client.getCloseInfo().msFromLastFrameToClose).toBe(300);
            } finally {
                dateNowSpy.mockRestore();
            }
        });

        it('retains the first close info even after a later explicit close() call, which no-ops once ws is already null from the unexpected close', async () => {
            const client = makeClient();
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            mockWs.emit('close', { code: 1006, reason: 'abnormal', wasClean: false });
            await client.close();

            expect(client.getCloseInfo()).toEqual({
                code: 1006, reason: 'abnormal', wasClean: false, msFromLastFrameToClose: expect.any(Number),
            });
        });
    });

    describe('getFoundIdCollisionStats', () => {
        const found = (id: number, name?: string): void => {
            mockWs.simulateMessage(
                JSON.stringify({
                    method: 'TestReporter.found',
                    params: { id, name: name ?? `test${id}`, type: 'test' },
                })
            );
        };

        it('starts at all-zero before any found events', async () => {
            const client = new InspectorClient({ url: 'ws://localhost:6499', WebSocketClass: MockWebSocketConstructor });
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            expect(client.getFoundIdCollisionStats()).toEqual({ rawFoundCount: 0, uniqueFoundIdCount: 0, duplicateFoundIdCount: 0 });
        });

        it('reports zero duplicates for distinct ids', async () => {
            const client = new InspectorClient({ url: 'ws://localhost:6499', WebSocketClass: MockWebSocketConstructor });
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(1);
            found(2);
            found(3);

            expect(client.getFoundIdCollisionStats()).toEqual({ rawFoundCount: 3, uniqueFoundIdCount: 3, duplicateFoundIdCount: 0 });
        });

        it('counts a repeated id as a duplicate found event — direct evidence of the Bun TestReporter id-collision bug', async () => {
            const client = new InspectorClient({ url: 'ws://localhost:6499', WebSocketClass: MockWebSocketConstructor });
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(1, 'first test assigned id 1');
            found(2);
            found(1, 'second, DIFFERENT test that collided onto id 1');

            expect(client.getFoundIdCollisionStats()).toEqual({ rawFoundCount: 3, uniqueFoundIdCount: 2, duplicateFoundIdCount: 1 });
        });

        it('counts each repeat of the same id as its own duplicate event', async () => {
            const client = new InspectorClient({ url: 'ws://localhost:6499', WebSocketClass: MockWebSocketConstructor });
            const connectPromise = client.connect();
            mockWs.simulateOpen();
            await connectPromise;

            found(1);
            found(1);
            found(1);

            expect(client.getFoundIdCollisionStats()).toEqual({ rawFoundCount: 3, uniqueFoundIdCount: 1, duplicateFoundIdCount: 2 });
        });
    });

    describe('onRequestStall', () => {
        const makeClient = (onRequestStall?: (info: RequestStallInfo) => void): InspectorClient => new InspectorClient({
            url:      'ws://localhost:6499',
            handlers: onRequestStall ? { onRequestStall } : undefined,

            WebSocketClass: MockWebSocketConstructor,
        });

        it('fires onRequestStall when a request goes unanswered for 2000ms while other frames keep arriving', async () => {
            jest.useFakeTimers();
            const realDateNow = Date.now.bind(Date);
            let fakeNow = realDateNow();
            const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
            try {
                const onRequestStall = mock((_info: RequestStallInfo) => {});
                const client = makeClient(onRequestStall);

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('TestReporter.enable', {});
                sendPromise.catch(() => {});

                // A frame arrives 1000ms after the request was sent, refreshing lastFrameReceivedAt.
                fakeNow += 1000;
                jest.advanceTimersByTime(1000);
                mockWs.simulateMessage(
                    JSON.stringify({
                        method: 'TestReporter.found',
                        params: { id: 999, name: 'other', type: 'test' },
                    })
                );

                // Advance to the 2000ms stall-watchdog mark: 1000ms since that frame.
                fakeNow += 1000;
                jest.advanceTimersByTime(1000);
                await Promise.resolve();

                expect(onRequestStall).toHaveBeenCalledTimes(1);
                expect(onRequestStall).toHaveBeenCalledWith({
                    method: 'TestReporter.enable', id: 1, msUnanswered: 2000, msSinceLastFrame: 1000,
                });
            } finally {
                dateNowSpy.mockRestore();
                jest.useRealTimers();
            }
        });

        it('does not fire onRequestStall once the request has already resolved before the 2000ms mark', async () => {
            jest.useFakeTimers();
            try {
                const onRequestStall = mock((_info: RequestStallInfo) => {});
                const client = makeClient(onRequestStall);

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('TestReporter.enable', {});
                const sentMessage = JSON.parse(mockWs.sentMessages[0]);
                mockWs.simulateMessage(JSON.stringify({ id: sentMessage.id, result: {} }));
                await sendPromise;

                jest.advanceTimersByTime(2000);
                await Promise.resolve();

                expect(onRequestStall).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('does not fire onRequestStall when no frames have arrived at all since the request (total silence is a DIFFERENT, already-covered signal)', async () => {
            jest.useFakeTimers();
            const realDateNow = Date.now.bind(Date);
            let fakeNow = realDateNow();
            const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
            try {
                const onRequestStall = mock((_info: RequestStallInfo) => {});
                const client = makeClient(onRequestStall);

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const sendPromise = client.send('TestReporter.enable', {});
                sendPromise.catch(() => {});

                fakeNow += 2000;
                jest.advanceTimersByTime(2000);
                await Promise.resolve();

                expect(onRequestStall).not.toHaveBeenCalled();
            } finally {
                dateNowSpy.mockRestore();
                jest.useRealTimers();
            }
        });

        it('does not schedule a stall watchdog timer when no onRequestStall handler is registered', async () => {
            jest.useFakeTimers();
            try {
                const client = makeClient();

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const baseline = jest.getTimerCount();
                const sendPromise = client.send('TestReporter.enable', {});
                sendPromise.catch(() => {});

                // Only the per-request timeout timer — no stall watchdog.
                expect(jest.getTimerCount()).toBe(baseline + 1);
            } finally {
                jest.useRealTimers();
            }
        });

        it('clears the stall watchdog timer once the response arrives, leaving no dangling timer', async () => {
            jest.useFakeTimers();
            try {
                const onRequestStall = mock((_info: RequestStallInfo) => {});
                const client = makeClient(onRequestStall);

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const baseline = jest.getTimerCount();
                const sendPromise = client.send('TestReporter.enable', {});
                expect(jest.getTimerCount()).toBe(baseline + 2); // request timeout + stall watchdog

                const sentMessage = JSON.parse(mockWs.sentMessages[0]);
                mockWs.simulateMessage(JSON.stringify({ id: sentMessage.id, result: {} }));
                await sendPromise;

                expect(jest.getTimerCount()).toBe(baseline);

                jest.advanceTimersByTime(2000);
                expect(onRequestStall).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('close() clears a pending stall watchdog timer, leaving no dangling timer', async () => {
            jest.useFakeTimers();
            try {
                const onRequestStall = mock((_info: RequestStallInfo) => {});
                const client = makeClient(onRequestStall);

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const baseline = jest.getTimerCount();
                const sendPromise = client.send('TestReporter.enable', {});
                sendPromise.catch(() => {});
                expect(jest.getTimerCount()).toBe(baseline + 2);

                await client.close();

                expect(jest.getTimerCount()).toBe(baseline);
            } finally {
                jest.useRealTimers();
            }
        });

        it('an unexpected close clears a pending stall watchdog timer, leaving no dangling timer', async () => {
            jest.useFakeTimers();
            try {
                const onRequestStall = mock((_info: RequestStallInfo) => {});
                const client = makeClient(onRequestStall);

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                const baseline = jest.getTimerCount();
                const sendPromise = client.send('TestReporter.enable', {});
                sendPromise.catch(() => {});
                expect(jest.getTimerCount()).toBe(baseline + 2);

                mockWs.close();

                expect(jest.getTimerCount()).toBe(baseline);
            } finally {
                jest.useRealTimers();
            }
        });

        it('a send() error path clears a pending stall watchdog timer, leaving no dangling timer', async () => {
            jest.useFakeTimers();
            try {
                const onRequestStall = mock((_info: RequestStallInfo) => {});
                const client = makeClient(onRequestStall);

                const connectPromise = client.connect();
                mockWs.simulateOpen();
                await connectPromise;

                mockWs.send = () => {
                    throw new Error('boom');
                };

                const baseline = jest.getTimerCount();
                const sendError = await client.send('TestReporter.enable', {}).catch((e: unknown) => e);
                expect(sendError).toBeInstanceOf(Error);

                expect(jest.getTimerCount()).toBe(baseline);
            } finally {
                jest.useRealTimers();
            }
        });
    });
});

describe('InspectorClient test progress (for the drain handshake)', () => {
    let socket: MockWebSocketServer;
    let client: InspectorClient;

    beforeEach(async () => {
        socket = new MockWebSocketServer();
        client = new InspectorClient({
            url:            'ws://localhost:6499',
            WebSocketClass: function() {
                return socket;
            } as unknown as ConstructorParameters<typeof InspectorClient>[0]['WebSocketClass'],
        });
        const connected = client.connect();
        socket.simulateOpen();
        await connected;
    });

    const found = (id: number, type: 'test' | 'describe' = 'test'): void => socket.simulateMessage(JSON.stringify({ method: 'TestReporter.found', params: { id, name: `n${id}`, type } }));
    const start = (id: number): void => socket.simulateMessage(JSON.stringify({ method: 'TestReporter.start', params: { id } }));
    const end = (id: number, status = 'pass'): void => socket.simulateMessage(JSON.stringify({ method: 'TestReporter.end', params: { id, status, elapsed: 1 } }));

    it('starts at nothing', () => {
        expect(client.getTestProgress()).toEqual({ testStarts: 0, testsRunning: 0, foundTests: 0, unendedTests: 0 });
    });

    it('counts test starts (retries included), running tests, and the found tests with those not ended; describe blocks are left out', () => {
        found(1, 'describe');
        found(2);
        found(3);
        found(4);
        start(1);
        start(2);
        start(2);
        expect(client.getTestProgress()).toEqual({ testStarts: 2, testsRunning: 1, foundTests: 3, unendedTests: 3 });
        end(2);
        end(3, 'skip');
        end(1);
        expect(client.getTestProgress()).toEqual({ testStarts: 2, testsRunning: 0, foundTests: 3, unendedTests: 1 });
    });

    it('counts found tests afresh from startProgressWindow on, leaving starts and running tests as they are', () => {
        found(1);
        found(2);
        start(1);
        client.startProgressWindow();
        expect(client.getTestProgress()).toEqual({ testStarts: 1, testsRunning: 1, foundTests: 0, unendedTests: 0 });
        // Test 2 was found before the window: its end changes nothing in it.
        end(2, 'skip');
        found(3);
        expect(client.getTestProgress()).toEqual({ testStarts: 1, testsRunning: 1, foundTests: 1, unendedTests: 1 });
        end(1);
        start(3);
        end(3);
        expect(client.getTestProgress()).toEqual({ testStarts: 2, testsRunning: 0, foundTests: 1, unendedTests: 0 });
    });

    it('keeps a reused id\'s first found event, which can never end, among the unended', () => {
        found(1);
        found(1);
        start(1);
        end(1);
        expect(client.getTestProgress()).toEqual({ testStarts: 1, testsRunning: 0, foundTests: 2, unendedTests: 1 });
    });

    it('ignores start and end events for unknown ids', () => {
        found(1);
        start(1);
        start(9);
        end(9);
        expect(client.getTestProgress()).toEqual({ testStarts: 1, testsRunning: 1, foundTests: 1, unendedTests: 1 });
    });

    it('calls a progress listener after every event frame, not for a response or a malformed frame, until unsubscribed', () => {
        const listener = mock();
        const unsubscribe = client.onProgress(listener);
        found(1);
        start(1);
        end(1);
        socket.simulateMessage(JSON.stringify({ method: 'Heap.garbageCollected', params: {} }));
        expect(listener).toHaveBeenCalledTimes(4);
        socket.simulateMessage(JSON.stringify({ id: 99, result: {} }));
        socket.simulateMessage('not json');
        expect(listener).toHaveBeenCalledTimes(4);

        unsubscribe();
        found(2);
        expect(listener).toHaveBeenCalledTimes(4);
    });

    it('calls the listener with the event already counted', () => {
        found(1);
        const seen: number[] = [];
        client.onProgress(() => seen.push(client.getTestProgress().testStarts));
        start(1);
        expect(seen).toEqual([1]);
    });

    it('calls every listener even when one unsubscribes itself while being called', () => {
        const calls: string[] = [];
        const unsubscribeFirst = client.onProgress(() => {
            calls.push('first');
            unsubscribeFirst();
        });
        client.onProgress(() => calls.push('second'));
        found(1);
        found(2);
        expect(calls).toEqual(['first', 'second', 'second']);
    });

    it('reports hasClosed, and tells the listeners, when the socket closes', () => {
        const listener = mock(() => client.hasClosed);
        client.onProgress(listener);
        expect(client.hasClosed).toBe(false);

        socket.close();

        expect(client.hasClosed).toBe(true);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener.mock.results[0]?.value).toBe(true);
    });

    it('reports hasClosed, and tells the listeners, when the client is closed', async () => {
        // A socket whose close() fires no close event: only the client's close() can tell the listeners.
        socket.close = () => {
            socket.readyState = WebSocket.CLOSED;
        };
        const listener = mock(() => client.hasClosed);
        client.onProgress(listener);

        await client.close();

        expect(client.hasClosed).toBe(true);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener.mock.results[0]?.value).toBe(true);
    });
});

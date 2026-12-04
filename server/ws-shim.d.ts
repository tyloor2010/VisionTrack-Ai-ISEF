declare module "ws" {
  import type { EventEmitter } from "node:events";
  import type { IncomingMessage, Server } from "node:http";
  import type { Duplex } from "node:stream";

  export class WebSocket extends EventEmitter {
    static OPEN: number;
    static CLOSED: number;
    readyState: number;
    bufferedAmount: number;
    binaryType: "nodebuffer" | "arraybuffer" | "fragments" | "blob";
    constructor(address: string, options?: { headers?: Record<string, string> });
    on(event: "open", listener: () => void): this;
    off(event: "open", listener: () => void): this;
    on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): this;
    off(event: "message", listener: (data: Buffer, isBinary: boolean) => void): this;
    on(event: "close", listener: () => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    send(data: string | Buffer, callback?: (error?: Error) => void): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
  }

  export class WebSocketServer extends EventEmitter {
    clients: Set<WebSocket>;
    constructor(options: {
      server?: Server;
      noServer?: boolean;
      path?: string;
      maxPayload?: number;
      perMessageDeflate?: boolean;
      verifyClient?: (
        info: { origin: string; secure: boolean; req: IncomingMessage },
        done: (accepted: boolean, statusCode?: number, message?: string) => void,
      ) => void;
    });
    on(event: "connection", listener: (socket: WebSocket, request: IncomingMessage) => void): this;
    emit(event: "connection", socket: WebSocket, request: IncomingMessage): boolean;
    handleUpgrade(
      request: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      callback: (client: WebSocket) => void,
    ): void;
    close(callback?: (error?: Error) => void): void;
  }
}

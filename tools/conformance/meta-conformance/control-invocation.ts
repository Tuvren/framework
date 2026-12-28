import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";

export const CONTROL_INVOCATION = "TUVREN_VERIFICATION_CONTROLS";
export const CONTROL_DRIVER =
  "tools/conformance/meta-conformance/negative-controls.ts";
const host = "127.0.0.1";
const invocationAddress = /^(\d+):([\da-f-]+)$/u;
const exchangeLimits = {
  maxBytes: 16 * 1024 * 1024,
  idleMs: 5000,
  deadlineMs: 15_000,
};

// One newline-delimited frame in each direction on numeric loopback. Bound
// the socket lifetime too, including connect and a blocked response write.
const receive = (
  socket: Socket,
  limits: typeof exchangeLimits,
  complete: (value: unknown) => void
) => {
  const abort = () => socket.destroy();
  const deadline = setTimeout(abort, limits.deadlineMs);
  socket.setTimeout(limits.idleMs, abort);
  socket.once("close", () => clearTimeout(deadline));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  const read = (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > limits.maxBytes || socket.destroyed) {
      abort();
      return;
    }
    try {
      const newline = chunk.indexOf(10);
      if (newline === -1) {
        text += decoder.decode(chunk, { stream: true });
        return;
      }
      socket.off("data", read);
      if (newline !== chunk.length - 1) {
        abort();
        return;
      }
      complete(JSON.parse(text + decoder.decode(chunk)));
    } catch {
      abort();
    }
  };
  socket.on("data", read);
};

export const startControlInvocation = async (limits = exchangeLimits) => {
  const token = randomUUID();
  const reports = new Map<string, string>();
  const exchange = (request: unknown): string | undefined => {
    if (
      !Array.isArray(request) ||
      request[0] !== token ||
      typeof request[1] !== "string"
    ) {
      throw new Error("invalid control request");
    }
    const [, key, body] = request;
    if (request.length === 2) {
      return reports.get(key);
    }
    if (request.length !== 3 || typeof body !== "string") {
      throw new Error("invalid control publication");
    }
    if (!reports.has(key)) {
      reports.set(key, body);
    }
    return undefined;
  };
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    receive(socket, limits, (request) => {
      socket.end(`${JSON.stringify(exchange(request) ?? null)}\n`);
    });
  });
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("missing control invocation port");
  }
  return {
    address: `${address.port}:${token}`,
    close() {
      server.close();
      for (const socket of clients) {
        socket.destroy();
      }
    },
  };
};

// Only an acknowledged miss (undefined) is eligible for publication. A
// declined exchange (null) leaves the consumer entirely independent.
export const exchangeControlReports = async (
  address: string,
  key: string,
  body?: string,
  limits = exchangeLimits
): Promise<string | undefined | null> => {
  const match = invocationAddress.exec(address);
  if (!match) {
    throw new Error("invalid control invocation");
  }
  const request = body === undefined ? [match[2], key] : [match[2], key, body];
  const frame = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(frame) > limits.maxBytes) {
    return null;
  }
  return await new Promise((resolve, reject) => {
    const socket = connect({ host, port: Number(match[1]) });
    let connected = false;
    socket.once("connect", () => {
      connected = true;
      socket.write(frame);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (!connected && error.code !== "ETIMEDOUT") {
        reject(error);
      }
      socket.destroy();
    });
    socket.once("close", () => resolve(null));
    receive(socket, limits, (response) => {
      if (response === null) {
        resolve(undefined);
      } else if (typeof response === "string" && body === undefined) {
        resolve(response);
      }
      socket.destroy();
    });
  });
};

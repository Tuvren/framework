import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";

export const CONTROL_INVOCATION = "TUVREN_VERIFICATION_CONTROLS";
export const CONTROL_DRIVER =
  "tools/conformance/meta-conformance/negative-controls.ts";
const host = "127.0.0.1";
const invocationAddress = /^(\d+):([\da-f-]+)$/u;

// One newline-delimited request per direct TCP connection. No URL, HTTP
// proxy resolution, redirect handling or fetch diagnostics on either side.
export const startControlInvocation = async () => {
  const token = randomUUID();
  const reports = new Map<string, string>();
  const exchange = (line: string): string | undefined => {
    const request: unknown = JSON.parse(line);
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
    if (typeof body !== "string") {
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
    let line = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      line += chunk;
      if (!line.endsWith("\n")) {
        return;
      }
      try {
        socket.end(JSON.stringify(exchange(line) ?? null));
      } catch {
        socket.destroy();
      }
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

export const exchangeControlReports = async (
  address: string,
  key: string,
  body?: string
): Promise<string | undefined> => {
  const match = invocationAddress.exec(address);
  if (!match) {
    throw new Error("invalid control invocation");
  }
  const socket = connect({ host, port: Number(match[1]) });
  try {
    const request =
      body === undefined ? [match[2], key] : [match[2], key, body];
    socket.write(`${JSON.stringify(request)}\n`);
    let text = "";
    socket.setEncoding("utf8");
    for await (const chunk of socket) {
      text += chunk;
    }
    const response: unknown = JSON.parse(text);
    if (response === null) {
      return undefined;
    }
    if (typeof response !== "string" || body !== undefined) {
      throw new Error("invalid control response");
    }
    return response;
  } finally {
    socket.destroy();
  }
};

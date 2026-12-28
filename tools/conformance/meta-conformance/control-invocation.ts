import { randomUUID } from "node:crypto";

import { serve } from "bun";

export const CONTROL_INVOCATION = "TUVREN_VERIFICATION_CONTROLS";

// The serial consumers exchange only immutable bytes. Nothing on disk, including
// a retained verification log, can seed a new invocation.
export const startControlInvocation = () => {
  const token = randomUUID();
  const reports = new Map<string, string>();
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== token) {
        return new Response(null, { status: 403 });
      }
      const key = new URL(request.url).pathname;
      if (request.method === "GET") {
        return new Response(reports.get(key), {
          status: reports.has(key) ? 200 : 204,
        });
      }
      if (request.method !== "PUT") {
        return new Response(null, { status: 405 });
      }
      const text = await request.text();
      if (reports.has(key)) {
        return new Response(null, { status: 409 });
      }
      reports.set(key, text);
      return new Response(null, { status: 201 });
    },
  });
  return {
    address: `${server.port}:${token}`,
    close: () => server.stop(true),
  };
};

const invocationAddress = /^(\d+):([\da-f-]+)$/u;

export const exchangeControlReports = async (
  address: string,
  key: string,
  body?: string
): Promise<string | undefined> => {
  const match = invocationAddress.exec(address);
  if (!match) {
    throw new Error("invalid control invocation");
  }
  const response = await fetch(`http://127.0.0.1:${match[1]}/${key}`, {
    method: body === undefined ? "GET" : "PUT",
    headers: { authorization: match[2] },
    redirect: "error",
    body,
  });
  if (body === undefined && response.status === 200) {
    return await response.text();
  }
  if (response.status !== (body === undefined ? 204 : 201)) {
    throw new Error(`control invocation rejected exchange: ${response.status}`);
  }
  return undefined;
};

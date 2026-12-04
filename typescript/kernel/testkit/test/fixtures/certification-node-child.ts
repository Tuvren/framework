import path from "node:path";

import { createPostgresBackend } from "@tuvren/backend-postgres";
import { createSqliteBackend } from "@tuvren/backend-sqlite";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import {
  createPostgresKernelSubstrate,
  createSqliteKernelSubstrate,
} from "../../../conformance-adapter/src/host-substrates.js";
import { serveNodeBackendCertification } from "../../src/node.js";

const [backend] = process.argv.slice(2);
if (backend !== "sqlite" && backend !== "postgres") {
  throw new Error("expected sqlite or postgres backend");
}

const substrate =
  backend === "sqlite"
    ? createSqliteKernelSubstrate()
    : createPostgresKernelSubstrate();
await serveNodeBackendCertification({
  createKernel: createRuntimeKernel,
  substrate: {
    ...substrate,
    open: async ({ storageRef }, options) => {
      const opened =
        backend === "sqlite"
          ? createSqliteBackend({
              ...options,
              databasePath: path.join(storageRef, "kernel.sqlite"),
            })
          : createPostgresBackend({
              ...options,
              database: storageRef,
              schemaName: "tuvren_cert",
            });
      return await Promise.resolve({
        backend: opened,
        close: async () => {
          await opened.close();
        },
      });
    },
  },
});

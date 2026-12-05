import { serveNodeBackendCertification } from "@tuvren/backend-testkit/node";
import { createRuntimeKernel } from "@tuvren/kernel-runtime";

import { snapshotSubstrate } from "./backend.ts";

await serveNodeBackendCertification({
  createKernel: createRuntimeKernel,
  substrate: snapshotSubstrate(process.cwd()),
});

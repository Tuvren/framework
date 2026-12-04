import { describe, test } from "node:test";

import { createBackendCertification } from "../../src/index.js";
import { memoryCertificationConfig } from "./certification-memory-substrate.js";

const certification = createBackendCertification(memoryCertificationConfig());
await certification.register({ describe, test });

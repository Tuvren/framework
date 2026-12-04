/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

export interface KernelBindingAdapterErrorEnvelope {
  readonly cause?: KernelBindingAdapterErrorEnvelope;
  readonly code: string;
  readonly details?: unknown;
  readonly message: string;
}

export interface KernelBindingOperationResultOutcome {
  readonly kind: "result";
  readonly value: unknown;
}

export interface KernelBindingOperationErrorOutcome {
  readonly error: KernelBindingAdapterErrorEnvelope;
  readonly kind: "error";
}

export type KernelBindingOperationOutcome =
  | KernelBindingOperationErrorOutcome
  | KernelBindingOperationResultOutcome;

export interface KernelBindingAdapterCapabilities {
  readonly adapterId: string;
  readonly capabilities: readonly string[];
  readonly packetId: string;
  readonly planVersion: string;
  readonly profiles?: readonly string[];
  readonly protocolVersion?: "0.1.0" | "0.2.0";
  readonly storageKinds?: readonly (
    | "host"
    | "none"
    | "postgres-database"
    | "sqlite-directory"
  )[];
}

const ADAPTER_PROTOCOL_ERROR_BRAND = Symbol.for(
  "tuvren.conformance.adapter-protocol-error"
);

export class KernelBindingProtocolError extends Error {
  readonly [ADAPTER_PROTOCOL_ERROR_BRAND] = true;
  readonly code:
    | "operation_cancelled_before_entry"
    | "adapter_instance_busy"
    | "backend_transaction_state"
    | "adapter_method_not_implemented";

  constructor(
    code:
      | "operation_cancelled_before_entry"
      | "adapter_instance_busy"
      | "backend_transaction_state"
      | "adapter_method_not_implemented",
    message: string
  ) {
    super(message);
    this.name = "KernelBindingProtocolError";
    this.code = code;
  }
}

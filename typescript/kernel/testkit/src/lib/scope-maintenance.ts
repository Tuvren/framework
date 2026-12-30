import type { RuntimeBackend } from "@tuvren/kernel-protocol";

export const scopeMaintenance = (inner: RuntimeBackend) => ({
  ...(inner.getScopeState === undefined
    ? {}
    : { getScopeState: inner.getScopeState.bind(inner) }),
  ...(inner.beginScopeClosure === undefined
    ? {}
    : { beginScopeClosure: inner.beginScopeClosure.bind(inner) }),
  ...(inner.retireScope === undefined
    ? {}
    : { retireScope: inner.retireScope.bind(inner) }),
  ...(inner.purgeScope === undefined
    ? {}
    : { purgeScope: inner.purgeScope.bind(inner) }),
});

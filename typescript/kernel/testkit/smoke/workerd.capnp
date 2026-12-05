using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [(name = "certify", worker = .worker)],
);

const worker :Workerd.Worker = (
  modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
  compatibilityDate = "2026-07-31",
  compatibilityFlags = ["disallow_eval_during_startup"],
);

// Verify each release with git ls-remote --tags https://github.com/<source>.git 'v<major>*'.
// Use the peeled commit for annotated tags. Update every use and version comment together.
const checkout = {
  sha: "3d3c42e5aac5ba805825da76410c181273ba90b1",
  source: "actions/checkout",
  tag: "v7.0.1",
} as const;
const cache = {
  sha: "55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
  source: "actions/cache",
  tag: "v6.1.0",
} as const;
const upload = {
  sha: "cf430e030ddbb5b0abf93d22962f4752f3646cd9",
  source: "actions/upload-artifact",
  tag: "v7.0.2",
} as const;
const installNix = {
  sha: "3138316df39ed29be04236d7ffc686fa525866aa",
  source: "DeterminateSystems/nix-installer-action",
  tag: "v23",
} as const;
const cacheNix = {
  sha: "7df957e333c1e5da7721f60227dbba6d06080569",
  source: "nix-community/cache-nix-action",
  tag: "v7.0.2",
} as const;
const setup = "./.github/actions/setup-toolchain";

export const reviewedActions = {
  ".github/actions/setup-toolchain/action.yml": {
    "runs.steps.0": installNix,
    "runs.steps.1": cacheNix,
  },
  ".github/workflows/ci.yml": {
    "jobs.bazel.steps.0": checkout,
    "jobs.bazel.steps.1": setup,
    "jobs.verify.steps.0": checkout,
    "jobs.verify.steps.1": setup,
    "jobs.verify.steps.2": cache,
    "jobs.verify.steps.3": cache,
    "jobs.verify.steps.7": upload,
  },
  ".github/workflows/release.yml": {
    "jobs.publish.steps.0": checkout,
    "jobs.publish.steps.1": installNix,
  },
} as const;

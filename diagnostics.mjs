// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createBunGateway",
    from: "@absolutejs/router/bun",
    fields: {
      resolve: "function",
      target: "function",
      trustForwardedFor: "boolean",
      publicProtocol: ["http", "https"],
      preserveHost: "boolean",
      upstreamOpenTimeoutMs: "number",
      upstreamHeadersTimeoutMs: "number",
      onUpstreamFailure: "function",
      onError: "function",
      forwardHeaders: "function",
    },
  },
  {
    name: "createRouter",
    from: "@absolutejs/router",
    fields: {
      maxTenants: "number",
      balance: ["sticky", "round-robin", "least-connections"],
      load: "function",
      allow: "function",
      clock: "function",
    },
  },
];
function inspectRouter(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (
      ["upstreamOpenTimeoutMs", "upstreamHeadersTimeoutMs"].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "router diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectRouter);
  },
};

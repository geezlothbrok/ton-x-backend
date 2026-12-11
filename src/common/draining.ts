/**
 * Set when this copy has been asked to stop (D-061): readiness answers "not ready" so the
 * load balancer stops sending requests, while the ones already here finish.
 */
export const draining = { on: false };

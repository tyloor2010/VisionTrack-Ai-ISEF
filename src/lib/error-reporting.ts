export function reportError(error: unknown, context: Record<string, unknown> = {}) {
  console.error("VisionTrack UI error", { error, path: window.location.pathname, ...context });
}


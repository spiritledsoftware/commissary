type FetchHandler = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) => Response | Promise<Response>;

let fetchHandler: FetchHandler | undefined;

let fetchLoading: Promise<FetchHandler> | undefined;

/**
 * Loads the HTTP runtime on the first `fetch` request rather than at module evaluation, so Worker startup stays well
 * within Cloudflare's startup CPU limit (#426) and cron-only invocations skip loading the HTTP router and routes.
 */
const loadFetch = (): Promise<FetchHandler> => {
  fetchLoading ??= Promise.all([
    import("@commissary/state"),
    import("./http/handler.ts"),
    import("./http/hosts.ts"),
    import("./worker-env.ts"),
  ])
    .then(([{ retryOnCodeUpdate }, { handler }, { misdirected }, { requestContext }]) => {
      const ready: FetchHandler = (request, env, ctx) =>
        misdirected(request.url, env) ??
        handler(request, requestContext(retryOnCodeUpdate(env), ctx, request.url));

      fetchHandler = ready;
      fetchLoading = undefined;

      return ready;
    })
    .catch((error) => {
      fetchLoading = undefined;

      throw error;
    });

  return fetchLoading;
};

/**
 * The API Worker (ADR 0030): the client API and the cron jobs. Its Durable Objects are the state Worker's (apps/state),
 * bound by script name (alchemy.run.ts); a deploy of the state Worker resets them, and the calls cut off then are
 * retried once (`retryOnCodeUpdate`).
 */
export const api = {
  // Only the client API and `/healthz` are served here (src/http/hosts.ts); the rest is the app Worker's.
  fetch: (request, env, ctx) =>
    fetchHandler !== undefined
      ? fetchHandler(request, env, ctx)
      : loadFetch().then((ready) => ready(request, env, ctx)),
  // Cron jobs (model catalog refresh, ...) are listed in `scheduledTasks` (src/scheduled.ts).
  scheduled: async (controller, env, ctx) => {
    const [{ retryOnCodeUpdate }, { dispatchScheduled }] = await Promise.all([
      import("@commissary/state"),
      import("./scheduled.ts"),
    ]);

    return dispatchScheduled(controller, retryOnCodeUpdate(env), ctx);
  },
} satisfies Required<Pick<ExportedHandler<Env>, "fetch" | "scheduled">>;

export default api;

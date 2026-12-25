import { makeWebHandler } from "./app.ts";

let webHandler: ReturnType<typeof makeWebHandler>["handler"] | undefined;

/**
 * The API Worker's web handler, built once per isolate on the first request (not at module evaluation, so Worker
 * startup stays within Cloudflare's startup CPU limit and cron-only invocations skip building the HTTP router);
 * `env`/`ctx` are provided per request.
 */
export const handler: ReturnType<typeof makeWebHandler>["handler"] = (request, context) => {
  webHandler ??= makeWebHandler().handler;

  return webHandler(request, context);
};

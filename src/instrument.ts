import * as Sentry from "@sentry/node";

/**
 * Sentry, preloaded with `node --import` so its hooks are in place before
 * Fastify and pino load — an ESM graph is linked before `main.ts` runs a line,
 * so an init there would instrument nothing.
 *
 * On when `SENTRY_DSN` is set and a no-op otherwise; `SENTRY_ENVIRONMENT` and
 * `SENTRY_RELEASE` are read from the environment too. Every `error`-level log
 * line becomes an event, which covers the unhandled-route handler and every
 * background worker alike, since each of them reports through `app.log`; so
 * does every `console.error`, which is how the indexer loop, the pool's idle
 * client and a failed boot report, outside `app.log`. No line is shipped as a
 * Sentry log. No trace headers go out: the RPC and the
 * object store are someone else's APIs.
 *
 * No breadcrumb is kept for an outgoing `fetch`. Every RPC call is one, and a
 * breadcrumb records the request's URL with its path, which for an RPC endpoint
 * is its key: each event would carry the keys of every endpoint in `RPC_URL`.
 *
 * The Fastify hook reports nothing itself. It fires on every throw, before the
 * error handler has set a status, so a refused request — a 400, a 401, a 503
 * while the index catches up — reads to it as a crash. The handler's own
 * `error` line is the one report of a real fault.
 */
Sentry.init({
  tracePropagationTargets: [],
  integrations: [
    Sentry.pinoIntegration({ error: { levels: ["error", "fatal"] }, log: { levels: [] } }),
    Sentry.fastifyIntegration({ shouldHandleError: () => false }),
    Sentry.captureConsoleIntegration({ levels: ["error"] }),
    Sentry.nativeNodeFetchIntegration({ breadcrumbs: false }),
  ],
});

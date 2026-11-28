import process from 'node:process'
import { Elysia } from 'elysia'
import { getFormattingMethodName, getIP } from './helpers'
import { Log } from './log'
import type { IPHeaders, Logger, LogObject, RequestLoggerOptions } from './logger-types'

/**
 * The Elysia instance returned by this plugin.
 *
 * Elysia's class generic parameters changed between 1.x and 2.x, so the return
 * type is expressed as the consumer's `Elysia` instance with only the context
 * properties this plugin adds (`ip` and `log`). This keeps the generated
 * declaration valid regardless of which Elysia major version is installed,
 * while still letting `.use()` infer the injected context on route handlers.
 */
export type ElysiaLoggerPlugin = Elysia & {
	'~Singleton': {
		decorator: {}
		store: {}
		derive: {
			readonly ip: string | undefined
			readonly log: Logger
		}
	}
}

/**
 * List of IP headers to check in order of priority.
 *
 * @remarks
 * The order of the headers in this list determines the priority of the headers to use when determining the client IP address.
 * If the first header is not present, the second header is checked, and so on.
 */
export const headersToCheck: IPHeaders[] = [
	'x-forwarded-for', // X-Forwarded-For is the de-facto standard header
	'x-real-ip', // Nginx proxy/FastCGI
	'x-client-ip', // Apache [mod_remoteip](https://httpd.apache.org/docs/2.4/mod/mod_remoteip.html#page-header)
	'cf-connecting-ip', // Cloudflare
	'fastly-client-ip', // Fastly
	'x-cluster-client-ip', // GCP
	'x-forwarded', // RFC 7239
	'forwarded-for', // RFC 7239
	'forwarded', // RFC 7239
	'appengine-user-ip', // GCP
	'true-client-ip', // Akamai and Cloudflare
	'cf-pseudo-ipv4', // Cloudflare
]

/**
 * Per-request data shared between the lifecycle hooks registered by this plugin.
 *
 * Elysia's `store` is app-wide state rather than request-scoped, and in Elysia 2
 * it is only populated when state is explicitly registered. A `WeakMap` keyed by
 * the incoming `Request` keeps the timestamp and error isolated to a single
 * request and works identically across Elysia 1.x and 2.x.
 */
type RequestLogState = {
	requestStart?: bigint
	error?: unknown
}

const requestLogState = new WeakMap<Request, RequestLogState>()

/**
 * Creates a middleware function that logs incoming requests and outgoing responses.
 *
 * @param logger - The logger object to use for logging. Defaults to console.
 * @param options - The options object to configure the middleware.
 * @param options.level - The log level to use. Defaults to "info".
 * @param options.format - The log format to use. Can be a string or a function. Defaults to "json".
 * @param options.skip - A function that returns true to skip logging for a specific request.
 * @param options.includeHeaders - An array of headers to include in the log.
 * @param options.ipHeaders - An array of headers to check for the client IP address.
 *
 * @returns A middleware function that logs incoming requests and outgoing responses.
 */
export function ElysiaLogging(logger: Logger = console, options: RequestLoggerOptions = {}): ElysiaLoggerPlugin {
	const { level = 'info', format = 'json', skip = undefined, includeHeaders = ['x-forwarded-for', 'authorization'], ipHeaders = headersToCheck } = options

	if (typeof format === 'string' && getFormattingMethodName(format) in Log.prototype === false) {
		throw new Error(`Formatter '${format}' not found!`)
	}

	return new Elysia({ name: 'logger' })
		.derive(({ request, server }) => {
			const clientIP = server ? (getIP(request.headers, ipHeaders) ?? server.requestIP(request)?.address ?? undefined) : undefined
			return { ip: clientIP }
		})
		.derive(() => ({
			log: logger,
		}))
		.onError(({ request, error }) => {
			requestLogState.set(request, { ...requestLogState.get(request), error })
		})
		.onRequest(({ request }) => {
			requestLogState.set(request, { ...requestLogState.get(request), requestStart: process.hrtime.bigint() })
		})
		.onAfterResponse((ctx) => {
			if (skip && typeof skip === 'function' && skip(ctx)) {
				return
			}

			const state = requestLogState.get(ctx.request)

			const duration = state?.requestStart !== undefined ? Number(process.hrtime.bigint() - state.requestStart) : 0

			// Elysia 1.x writes the resolved status back to `set.status` during the
			// response mapping, so it is always populated by the time this hook runs.
			// Elysia 2.x leaves it `undefined` for the common 200 fast-path, so fall
			// back to 200 to preserve the same logging output across both versions.
			const statusCode = ctx.set.status ?? 200

			const logObject: Log = new Log({
				request: {
					ip: ctx.ip,
					method: ctx.request.method,
					url: {
						path: ctx.path,
						params: Object.fromEntries(new URLSearchParams(new URL(ctx.request.url).search)),
					},
				},
				response: {
					status_code: statusCode,
					time: duration,
				},
			})

			if (state?.error !== undefined) {
				logObject.error = state.error as string | Error | object
			}

			// Add request ID if it exists
			if (ctx.request.headers.has('x-request-id')) {
				logObject.log.request.requestID = ctx.request.headers.get('x-request-id')!
			}

			// Include headers
			for (const header of includeHeaders) {
				if (ctx.request.headers.has(header)) {
					logObject.log.request.headers = {
						...logObject.log.request.headers,
						[header]: ctx.request.headers.get(header)!,
					}
				}
			}

			let logOutput: string | LogObject

			// If the log format is a function, call it and log the output
			if (typeof format === 'function') {
				logOutput = format(logObject.log)
			} else if (typeof format === 'string') {
				const formattingMethod = getFormattingMethodName(format) as Exclude<Exclude<Exclude<keyof typeof logObject, 'prototype'>, 'log'>, 'error'>
				logOutput = logObject[formattingMethod]()
			} else {
				throw new Error(`Invalid formatting method type '${typeof format}'!`)
			}

			// This invokes, e.g. `logger.info(logOutput)` for any given level
			logger[level as keyof typeof logger](logOutput)
		})
		.as('global') as unknown as ElysiaLoggerPlugin
}

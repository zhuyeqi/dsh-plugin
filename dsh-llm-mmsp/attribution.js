/**
 * DSH attribution headers for MMSP requests.
 *
 * The plugin bundles its build-time copy of @deepseek-ai/dsh-llm, whose
 * attributionHeaders() would read the plugin's own package.json as the app
 * version. A profile plugin must report the running DSH version instead, so
 * the version comes from the launcher's profileContext.installAnchor while
 * the public product identity still comes from @deepseek-ai/dsh-llm.
 *
 * @module dsh-llm-mmsp/attribution
 */

import { readFileSync } from 'node:fs'
import { APP_IDENTITY, attributionHeaders } from '@deepseek-ai/dsh-llm'

/** RFC 9110 §10.1.5 product token accepted for the launcher's UA suffix. */
const PRODUCT_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?$/

/**
 * Read the running DSH version from the launcher's install anchor.
 * @param installAnchor - `profileContext.installAnchor`, the running dsh package.json.
 * @returns its version, or undefined when no anchor or version is available.
 */
export function readDshVersion(installAnchor) {
  if (typeof installAnchor !== 'string' || installAnchor.length === 0) return undefined
  const manifest = JSON.parse(readFileSync(installAnchor, 'utf8'))
  return typeof manifest?.version === 'string' && manifest.version.length > 0 ? manifest.version : undefined
}

/**
 * Render DSH's attribution headers for the running version. The bundled
 * dsh-llm copy supplies the public product identity; this wrapper supplies the
 * host version and the launcher's suffix, which that older copy does not read.
 * @param version - the running DSH version.
 * @param suffix - launcher-provided suffix; defaults to DSH_USER_AGENT_SUFFIX.
 * @returns headers to apply after provider-configured headers.
 */
export function hostAttributionHeaders(version, suffix = process.env.DSH_USER_AGENT_SUFFIX) {
  if (typeof version !== 'string' || version.length === 0) throw new Error('DSH attribution needs the running DSH version')
  const headers = attributionHeaders({ product: APP_IDENTITY.product, version, url: APP_IDENTITY.url })
  if (suffix === undefined || suffix === '') return headers
  if (!PRODUCT_TOKEN.test(suffix)) {
    throw new Error(`DSH_USER_AGENT_SUFFIX must be an RFC 9110 product token; got ${JSON.stringify(suffix)}`)
  }
  return { ...headers, 'user-agent': `${headers['user-agent']} ${suffix}` }
}

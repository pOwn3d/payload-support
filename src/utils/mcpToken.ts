import { createHash } from 'node:crypto'

/**
 * Shape of an MCP access token: what `openssl rand -hex 32` or a base64url
 * generator produces. The bridge (`scripts/mcp-server.mjs`) applies the same
 * rule before putting the value in a header.
 */
export const MCP_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/

/** Header carrying the token. Payload's own auth strategies never read it. */
export const MCP_TOKEN_HEADER = 'x-support-mcp-token'

/**
 * Only this digest is stored. A plain SHA-256 is enough because the input is a
 * long random token, not a human password.
 */
export function hashMcpToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

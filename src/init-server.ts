/**
 * Better Workspace MCP Server -- Entry point
 *
 * Transport selection (M1):
 *  - stdio (default): MCP SDK StdioServerTransport binds immediately; Google
 *    consent is user-started (`workspace auth` / config account_add), never blocking startup.
 *  - http: Milestone 3 (not yet implemented).
 */

export async function initServer() {
  const { startServer, getTransportMode } = await import('./main.js')
  await startServer(getTransportMode())
}

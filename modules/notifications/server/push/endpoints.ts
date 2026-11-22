/*
 * Where the push services are reached instead of the addresses in the settings, by setting key. Empty in every real
 * server: only the module's test fixture writes here, and the module reads it only when the server runs for the tests
 * (WORKSPACE_TESTING), so that the end-to-end tests can point the providers at their stand-in (tests/support).
 */
export const testEndpoints: Record<string, string> = {};

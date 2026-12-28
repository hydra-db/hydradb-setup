/**
 * Experiment variants for claimable setup. `control` is today's behaviour.
 * Unknown, missing, or unreachable flags are already mapped to control by
 * `loadExperiments`.
 */
import type { Experiments } from "./analytics";

export function claimAfterFirstQuery(exp: Experiments): boolean {
  return exp.claimFlow === "claim-after-first-query";
}

export function mcpRequiresSignup(exp: Experiments): boolean {
  return exp.signupDoor === "mcp-requires-signup";
}

export const MCP_SIGNUP_URL = "https://dashboard.hydradb.com/sign-up?source=mcp_setup";

export function signupRequiredMessage(): string {
  return `This setup uses a HydraDB account, so it does not make a claimable database. Sign up at ${MCP_SIGNUP_URL}, then run \`npx -y @hydradb/setup@latest login\` (the user approves it in a browser), then run init again.`;
}

export const CLAIM_AFTER_QUERY_HINT =
  "Try HydraDB first: store something and search for it. After that first successful query, claim the database to keep it. `npx -y @hydradb/setup@latest claim` makes a new claim link whenever you need one.";

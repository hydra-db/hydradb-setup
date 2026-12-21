/** Text the installers write: the bundled skill, rules and notes. */

/** The hosted MCP server; agents with remote MCP + OAuth get only this URL. */
export const HOSTED_MCP_URL = "https://mcp.hydradb.com";

/** Fallback for agents that cannot do remote MCP with OAuth: reads the key at start-up. */
export const LAUNCHER = { command: "npx", args: ["-y", "@hydradb/setup@0", "mcp"] } as const;

export const SKILL_MD = `---
name: hydradb
description: Context for apps and agents with HydraDB, stored as a graph. Use when the user asks to remember something, recall past decisions or preferences, search their docs, or add memory, a company brain or document search to the app they are building.
---

# HydraDB

HydraDB gives apps and agents context, stored as a graph: memories (preferences, decisions, facts), knowledge (documents) and the links between them. It finds the parts that answer a question. Memory, company brains, document search and more build on it.

## In this project
- The database is named in \`.hydradb\` and in \`HYDRADB_DATABASE\`.
- The API key is \`HYDRADB_API_KEY\` in \`.env.local\` (or \`.env\` for Python). Never print it, log it or commit it.
- If the project's instructions name a HydraDB MCP server, use that one and no other. Otherwise use \`hydradb\` if it is available. Its tools: \`hydradb_ingest\` to remember, \`hydradb_query\` to recall.

## In app code
- TypeScript: \`@hydradb/sdk\`. Python: \`hydradb-sdk\`. Read the key from the environment, call HydraDB from server code only.
- Store a memory: \`POST /context/ingest\` with \`type=memory\`, \`database\`, \`collection\` (one per end user) and \`memories\`.
- Recall: \`POST /query\` with \`database\`, \`collection\`, \`query\`, \`type: "memory"\` or \`"all"\`.
- Indexing is asynchronous: poll \`GET /context/status\` before relying on a new memory.

Full reference for agents: https://docs.hydradb.com/llms.txt

## When something fails
Run \`npx -y @hydradb/setup@latest doctor\`. It checks the key, the database and a store-then-recall round trip, and explains 401/402/404 errors in plain words.
`;

const CLAIMABLE_NOTE = `
- This database is deleted at its deadline unless someone claims it. Before deploying, run \`npx -y @hydradb/setup@latest status\`: if it has no owner yet, the user claims it first. The claim link is private: never put it in code, commits or pull requests.`;

/** `mcp`: which MCP server belongs to this database, where an account's may be there too. */
export function projectNote(database: string, claimable = false, mcp = ""): string {
  return `## HydraDB
This project uses HydraDB (database \`${database}\`) to store and retrieve context.
- Key: \`HYDRADB_API_KEY\` from the environment, \`.env.local\`, or \`.env\` in a Python project. Never print, log or commit it.
- Docs for agents: https://docs.hydradb.com/llms.txt
- Check the setup: \`npx -y @hydradb/setup@latest doctor\`${mcp ? `\n- ${mcp}` : ""}${claimable ? CLAIMABLE_NOTE : ""}`;
}

export function cursorRule(note: string): string {
  return `---
description: How to use HydraDB (context for apps and agents) in this project
alwaysApply: false
---
${note}
`;
}

export function copilotInstructions(note: string): string {
  return `---
applyTo: "**"
---
${note}
`;
}

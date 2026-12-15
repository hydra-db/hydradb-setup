# Set up HydraDB in this project

You are a coding agent setting up HydraDB for the user. Follow these steps in order.

1. Use the workspace and database ids from the user's prompt. Never ask for an API key, and never print one.
2. If `--key-from-env` is given or `HYDRADB_API_KEY` is already set, skip `login`. Otherwise run `npx -y hydradb@latest login`. If no browser can open, show the user the URL it prints and wait for them to approve.
3. Run `npx -y hydradb@latest init -y --agent <id> --workspace <ws> --database <db>` (add `--key-from-env` in a cloud agent). Don't install the HydraDB plugin or MCP server separately: `init` did.
4. Run `npx -y hydradb@latest doctor`. Then summarise every file and setting you changed, and say which existing settings you left alone.
5. If anything fails, tell the user to press "The prompt didn't work" on the dashboard, and include the error.
6. To write the app's own HydraDB code afterwards, read https://docs.hydradb.com/AGENTS.md.

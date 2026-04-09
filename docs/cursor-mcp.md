# Cursor IDE — MCP Integration Guide

BrainDB can be integrated into Cursor IDE as an MCP server, allowing Cursor's AI to search your memories, store new context, and manage project knowledge directly from the chat.

## Prerequisites
- **BrainDB API Server** must be running (locally or via Docker).
- **Bun** or **Node.js** installed on your machine.

## Setup Methods

### 1. Global Setup (Persistent)
Adding BrainDB globally makes it available across all your Cursor projects.

1. Open Cursor and go to **Settings > Cursor Settings**.
2. Navigate to **Features > MCP**.
3. Click **+ Add New MCP Server**.
4. Fill in the details:
   - **Name**: `BrainDB`
   - **Type**: `command`
   - **Command**: `npx -y tsx /path/to/BrainDB/src/mcp-client.ts`
     - *Note: Replace `/path/to/BrainDB` with the absolute path to your local clone.*
   - **Environment Variables**:
     - `BRAINDB_URL`: `http://localhost:3197` (default)
     - `BRAINDB_API_TOKEN`: (optional, if you have security enabled)

### 2. Project-Scoped Setup (Recommended)
You can define BrainDB specifically for a repository using a `.cursor/mcp.json` file. This is useful for sharing configurations with team members.

1. In your project root, create a `.cursor` directory.
2. Create a file named `mcp.json` inside it.
3. Add the following configuration (see `.cursor/mcp.json.example` for a template):

```json
{
  "mcpServers": {
    "braindb": {
      "command": "bun",
      "args": ["run", "src/mcp-client.ts"],
      "env": {
        "BRAINDB_URL": "http://localhost:3197"
      }
    }
  }
}
```

## Available Tools
Once correctly configured, Cursor will have access to tools like:
- `braindb_recall`: Context-aware search.
- `braindb_remember`: Store new findings.
- `braindb_smart_context`: Load project-specific knowledge.
- `braindb_handover`: Read/write session handovers.

## Troubleshooting
- **Connection Failed**: Ensure the BrainDB API is running (`curl http://localhost:3197/health`).
- **Path Issues**: When using the global setup, always use absolute paths for the `mcp-client.ts` file.
- **Logs**: Check the MCP logs in Cursor's developer tools if tools are not appearing.

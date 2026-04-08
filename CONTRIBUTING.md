# Contributing to BrainDB

Thanks for your interest in contributing! BrainDB is a local-first AI memory system built with Bun, TypeScript, SQLite, and Hono.

## Development Setup

```bash
# Clone
git clone https://github.com/your-org/braindb.git
cd braindb

# Install dependencies
bun install

# Copy environment config
cp .env.example .env

# Run in development
bun run start

# Run tests
bun run test

# Type-check
bunx tsc --noEmit
```

## Project Structure

```
src/
  api.ts              # Main REST API (Hono)
  db.ts               # SQLite schema + prepared statements
  server.ts           # MCP stdio server
  mcp-client.ts       # MCP thin-client (proxies to REST API)
  inception-agent.ts  # Nightly fact-checking agent
  cortex-agent.ts     # Quality control agent
  mistral-agent.ts    # Mistral API agent
  agent-base.ts       # Shared agent base class
  agent-signal.ts     # Agent-to-agent messaging CLI
  orchestrator.ts     # Multi-agent round-based discussions
  gpu-wakeup.ts       # Wake-on-LAN for GPU machines
  agents/legacy/      # Legacy agent implementations (reference)
```

## Pull Request Guidelines

1. **One concern per PR** -- keep changes focused
2. **Type-check passes** -- run `bunx tsc --noEmit` before submitting
3. **No secrets** -- never commit API keys, tokens, or passwords
4. **Don't break the API** -- existing endpoints must keep their contract
5. **Test your changes** -- add tests for new features when possible

## Code Style

- TypeScript strict mode
- ES2022 modules
- Use `const` by default, `let` when needed
- Descriptive variable names
- Comments for non-obvious logic

## Reporting Issues

Open an issue with:
- What you expected
- What actually happened
- Steps to reproduce
- BrainDB version (`GET /health`)

## License

By contributing, you agree that your contributions will be licensed under the AGPL-3.0 license.

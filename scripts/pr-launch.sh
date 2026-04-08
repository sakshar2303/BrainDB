#!/bin/bash
# BrainDB PR Launch Script — Tag 0 Automatisierung
# Usage: ./scripts/pr-launch.sh [release|topics|awesome|discussion|all]

set -e
REPO="beckfexx/BrainDB"
ACTION="${1:-all}"

case "$ACTION" in
  release)
    echo "=== Creating GitHub Release ==="
    NOTES=$(cat <<'EOF'
## BrainDB v1.0.0 — Local-first AI Memory & Multi-Agent Orchestrator

### Highlights
- **Hybrid Search**: SQLite FTS5 + embedding vectors with Reciprocal Rank Fusion
- **Inception**: Nightly fact-validation against web sources (SearXNG + LLM)
- **autoDream**: Automated knowledge consolidation (merge, dedup, stale detection)
- **Multi-Agent Coordination**: Claims, handovers, heartbeats, signal protocol
- **Knowledge Graph**: Entity extraction, contradiction detection, temporal facts
- **51 MCP Tools** for Claude Code, Cursor, and MCP-compatible clients
- **110 REST API Endpoints** grouped into 7 domain modules

### Tech Stack
- TypeScript + Bun + Hono + SQLite (better-sqlite3) + FTS5
- Docker ready, runs anywhere
- AGPL-3.0

### Quick Start
```bash
git clone https://github.com/beckfexx/BrainDB.git && cd BrainDB
cp .env.example .env && bun install && bun run start
```
EOF
)
    gh release create v1.0.0 --repo "$REPO" --title "v1.0.0 — Local-first AI Memory" --notes "$NOTES" --target main
    echo "Release created!"
    ;;

  topics)
    echo "=== Setting GitHub Topics ==="
    gh api repos/$REPO/topics -X PUT \
      -f "names[]=ai-memory" \
      -f "names[]=mcp-server" \
      -f "names[]=claude-code" \
      -f "names[]=sqlite" \
      -f "names[]=agent-orchestration" \
      -f "names[]=knowledge-graph" \
      -f "names[]=local-first" \
      -f "names[]=typescript" \
      -f "names[]=bun" \
      -f "names[]=self-hosted"
    echo "Topics set!"
    ;;

  awesome)
    echo "=== Creating Awesome-List PRs ==="
    # awesome-mcp-servers
    TMPDIR=$(mktemp -d)
    cd "$TMPDIR"
    gh repo fork punkpeye/awesome-mcp-servers --clone 2>/dev/null || git clone "https://github.com/beckfexx/awesome-mcp-servers.git"
    cd awesome-mcp-servers
    git checkout -b add-braindb
    # Add BrainDB entry (find the right section)
    if grep -q "Memory" README.md; then
      sed -i '/## Memory/a - [BrainDB](https://github.com/beckfexx/BrainDB) — Local-first AI memory with hybrid search (FTS5+embeddings), multi-agent coordination, nightly fact-validation, and knowledge graph. 110 REST endpoints, 51 MCP tools. `AGPL-3.0`' README.md
    fi
    git add -A && git commit -m "Add BrainDB to Memory section" && git push origin add-braindb
    gh pr create --repo punkpeye/awesome-mcp-servers \
      --title "Add BrainDB — Local-first AI Memory with 51 MCP tools" \
      --body "BrainDB is a local-first AI memory system with hybrid search, multi-agent coordination, and nightly self-learning. Built with TypeScript, SQLite+FTS5, 110 REST endpoints, 51 MCP tools. AGPL-3.0."
    cd /tmp && rm -rf "$TMPDIR"
    echo "Awesome-list PR created!"
    ;;

  discussion)
    echo "=== Creating Launch Discussion ==="
    gh api repos/$REPO/discussions -X POST \
      -f "title=Welcome to BrainDB! What features would you want in an AI memory system?" \
      -f "body=BrainDB is now open source! I'd love to hear what features matter most to you for AI agent memory. Current highlights: hybrid search, nightly fact-checking (Inception), knowledge consolidation (autoDream), multi-agent coordination. What's missing? What would make you switch from your current setup?" \
      -f "category_id=1" 2>/dev/null || echo "Discussions need to be enabled in repo settings first"
    ;;

  all)
    $0 topics
    $0 release
    $0 discussion
    echo "=== All launch tasks complete! ==="
    echo "Manual steps remaining:"
    echo "  1. Post on Hacker News (see PR_LAUNCH_PLAN.md)"
    echo "  2. Post on Reddit (see PR_LAUNCH_PLAN.md)"
    echo "  3. Tweet thread (see PR_LAUNCH_PLAN.md)"
    ;;

  *)
    echo "Usage: $0 [release|topics|awesome|discussion|all]"
    exit 1
    ;;
esac

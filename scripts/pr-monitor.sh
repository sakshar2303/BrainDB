#!/bin/bash
# BrainDB Daily Stats Monitor
# Run via cron: 0 9 * * * /path/to/pr-monitor.sh

REPO="beckfexx/BrainDB"
DATE=$(date +%Y-%m-%d)
STATS_DIR="$(dirname "$0")/../stats"
mkdir -p "$STATS_DIR"

STARS=$(gh api repos/$REPO --jq '.stargazers_count')
FORKS=$(gh api repos/$REPO --jq '.forks_count')
WATCHERS=$(gh api repos/$REPO --jq '.subscribers_count')
ISSUES=$(gh api repos/$REPO --jq '.open_issues_count')

# Traffic (needs push access)
VIEWS=$(gh api repos/$REPO/traffic/views --jq '.count' 2>/dev/null || echo "0")
CLONES=$(gh api repos/$REPO/traffic/clones --jq '.count' 2>/dev/null || echo "0")
REFERRERS=$(gh api repos/$REPO/traffic/popular/referrers --jq '[.[].referrer] | join(", ")' 2>/dev/null || echo "")

echo "$DATE,$STARS,$FORKS,$WATCHERS,$ISSUES,$VIEWS,$CLONES,\"$REFERRERS\"" >> "$STATS_DIR/daily.csv"

echo "=== BrainDB Stats $DATE ==="
echo "Stars: $STARS | Forks: $FORKS | Watchers: $WATCHERS | Issues: $ISSUES"
echo "Views: $VIEWS | Clones: $CLONES"
echo "Referrers: $REFERRERS"

# BrainDB API Contract

> Stand: 2026-03-27
> Zweck: kleiner, praktischer Vertragsrahmen für die live erreichbare BrainDB-API

## Ziel

Diese Datei beschreibt die gewünschte P1-Richtung für die HTTP-API:
- dokumentierte Read-Endpunkte sollen einfach probe- und browserfreundlich sein
- GET/POST-Drift soll sichtbar werden
- parallele Sessions sollen denselben Vertrag prüfen können

## Read-Endpunkte

Diese Endpunkte sollten mittelfristig GET und POST oder mindestens eine klar dokumentierte, leicht prüfbare Read-Methode unterstützen:

- `/recall`
- `/context`
- `/smart-context`
- `/export`
- `/hybrid-search`

## Write-/Action-Endpunkte

Diese Endpunkte bleiben zunächst aktionsorientiert:

- `/remember`
- `/forget`
- `/learn`
- `/link`
- `/decay`
- später `/claim`
- später `/agent/heartbeat`

## Selbstauskunft

BrainDB sollte eine knappe Laufzeit-Selbstauskunft bekommen:

- `/capabilities`
- `/version`
- optional später `/static/openapi.json`

## Probe-Script

Für schnelle Live-Prüfungen gibt es:

```bash
cd /home/bexi/AI-projekte/bexlabsetup/braindb
npx tsx src/contract-check.ts
```

Optional mit anderer URL:

```bash
BRAINDB_URL=http://127.0.0.1:3197 npx tsx src/contract-check.ts
```

## Warum das wichtig ist

Der aktuelle Schmerzpunkt ist nicht primär fehlende Funktionalität, sondern Vertragsdrift:
- AGENTS.md kann GET dokumentieren
- die Live-API akzeptiert aber nur POST
- andere Sessions sehen dann nur 404/405 und arbeiten aneinander vorbei

Der Contract-Checker soll genau diese Drift früh sichtbar machen.

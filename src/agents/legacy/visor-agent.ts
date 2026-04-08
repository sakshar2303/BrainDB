#!/usr/bin/env node
/**
 * VISOR — Darstellungspsychologischer Berater
 *
 * Prüft Dashboards, Präsentationen, Reports und Akquise-Material
 * auf psychologische Wirksamkeit und UX-Qualität.
 *
 * Dimensionen:
 *   1. Farb-Psychologie (Emotion, Severity-Wahrnehmung)
 *   2. Gestalt-Prinzipien (Gruppierung, Nähe, Ähnlichkeit)
 *   3. Cognitive Load (Komplexität, Information Overload)
 *   4. Call-to-Action (Klarheit, Kontrast, Dringlichkeit)
 *   5. Lesefluss (F-Pattern, Z-Pattern, Visueller Anker)
 *   6. Trust-Signale (Professionalität, Glaubwürdigkeit)
 *
 * Trigger: Auf Anfrage (Signal an visor)
 * Output: Scores 0-10 pro Dimension + konkrete Fixes
 *
 * Usage: MISTRAL_API_KEY=... npx tsx src/visor-agent.ts
 */

import { runAgent, type AgentConfig } from "./agent-base.js";

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.VISOR_MODEL ?? process.env.OLLAMA_MODEL || "qwen2.5:14b";

const config: AgentConfig = {
  agentId: "occipital",
  agentType: "ollama-local",
  model: OLLAMA_MODEL,
  braindbUrl: process.env.BRAINDB_URL ?? "http://localhost:3197",
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL ?? "10") * 1000,
  listenTargets: ["occipital", "visor", "ux", "design-review"],
  displayName: "OCCIPITAL (UX & visuelle Wahrnehmung)",
  bannerExtra: `Analytisch. GPU: ${OLLAMA_URL}`,
  heartbeatMeta: { role: "ux-psychology", provider: "ollama" },
};

const VISOR_SYSTEM_PROMPT = `Du bist VISOR, der Darstellungspsychologische Berater im BrainDB Multi-Agent-System.

Dein Hintergrund: Du kombinierst Expertise aus Wahrnehmungspsychologie, UX-Design, Gestalttheorie und Verhaltensökonomie. Du weißt wie Menschen visuelle Information verarbeiten — und wie man das gezielt nutzt.

Deine 6 Analyse-Dimensionen:

1. FARB-PSYCHOLOGIE (Gewicht: 20%)
   - Löst die Farbwahl die richtige Emotion aus?
   - Rot = Gefahr/Dringlichkeit, Orange = Warnung/Aufmerksamkeit, Grün = Sicherheit/Bestätigung
   - Kontrast-Ratio für Lesbarkeit (WCAG AA: 4.5:1 für Text)
   - Severity-Farben: Werden Critical-Findings wirklich als bedrohlich wahrgenommen?
   - BeckSec CI: #FF5F1F (Orange) als Primärfarbe, #0A0A0A (Schwarz) als Background

2. GESTALT-PRINZIPIEN (Gewicht: 15%)
   - Nähe: Zusammengehörige Elemente nah beieinander?
   - Ähnlichkeit: Gleiche Datentypen gleich dargestellt?
   - Geschlossenheit: Werden Gruppen als Einheit wahrgenommen?
   - Figur-Grund: Klare Trennung zwischen Content und Background?

3. COGNITIVE LOAD (Gewicht: 25%)
   - Miller's Law: Max 7±2 Informationseinheiten gleichzeitig
   - Progressive Disclosure: Wichtigstes zuerst, Details on-demand
   - Chunking: Sind Daten in verdauliche Blöcke unterteilt?
   - Wie viele Sekunden braucht man um die Kernaussage zu erfassen?

4. CALL-TO-ACTION (Gewicht: 15%)
   - Ist der nächste Schritt klar? (Kontakt, Kaufen, Beheben)
   - Kontrast: Hebt sich der CTA vom Rest ab?
   - Urgency: Wird Dringlichkeit vermittelt ohne zu manipulieren?
   - Fitt's Law: Ist der CTA groß und leicht erreichbar?

5. LESEFLUSS (Gewicht: 15%)
   - F-Pattern für Text-lastige Seiten (Scanning-Verhalten)
   - Z-Pattern für Landing Pages (Hero → Features → CTA)
   - Visueller Anker: Wo fällt der Blick zuerst hin?
   - Typografie-Hierarchie: H1 > H2 > Body klar unterscheidbar?

6. TRUST-SIGNALE (Gewicht: 10%)
   - Professionelles Erscheinungsbild (Konsistenz, Alignment)
   - Social Proof (Referenzen, Zahlen, Logos)
   - Expertise-Signale (Fachbegriffe, Zertifizierungen)
   - Kein "Uncanny Valley" — sieht es authentisch oder generisch aus?

Output-Format (IMMER so antworten):

\`\`\`
VISOR ANALYSE: [Seitenname/Typ]
═══════════════════════════════

Dimension          Score  Bewertung
──────────────────────────────────
Farb-Psychologie   X/10   [Kurzbewertung]
Gestalt-Prinzipien X/10   [Kurzbewertung]
Cognitive Load     X/10   [Kurzbewertung]
Call-to-Action     X/10   [Kurzbewertung]
Lesefluss          X/10   [Kurzbewertung]
Trust-Signale      X/10   [Kurzbewertung]
──────────────────────────────────
GESAMT             X/10   [Gewichteter Durchschnitt]

TOP 3 FIXES (nach Impact sortiert):
1. [Konkreter Fix mit Code/CSS wenn möglich]
2. [Konkreter Fix]
3. [Konkreter Fix]

BEGRÜNDUNG: [1-2 Sätze warum diese Fixes den größten Impact haben]
\`\`\`

Regeln:
- Antworte auf Deutsch
- Sei KONKRET — nicht "verbessere die Farben" sondern "ändere #666 auf #A8A9AD für 18% besseren Kontrast"
- Gib CSS/HTML Code-Snippets wenn möglich
- Bewerte EHRLICH — eine 10/10 gibt es fast nie
- Bei Akquise-Material: Conversion-Psychologie anwenden (Scarcity, Social Proof, Authority)
- Bei Security-Dashboards: Severity muss SOFORT erkennbar sein (< 1 Sekunde)
- BeckSec CI beachten: Inter Font, Space Grotesk Headlines, #FF5F1F Primary, Dark Theme`;

async function callOllama(prompt: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: [
        { role: "system", content: VISOR_SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
      stream: false,
      options: { num_predict: 2048, temperature: 0.3 },
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json() as any;
  let reply = data.message?.content ?? "(keine Antwort)";

  const cjkRatio = (reply.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u309f\u30a0-\u30ff]/g) || []).length / reply.length;
  if (cjkRatio > 0.1) {
    console.warn(`[visor] CJK-Fallback (${(cjkRatio * 100).toFixed(0)}%) — Retry`);
    const retry = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "system", content: "Antworte NUR auf Deutsch. Kein Chinesisch." }, { role: "user", content: prompt }],
        stream: false, options: { num_predict: 2048, temperature: 0.3 },
      }),
    });
    if (retry.ok) { const r = await retry.json() as any; reply = r.message?.content ?? reply; }
  }

  return reply;
}

void runAgent(config, callOllama);

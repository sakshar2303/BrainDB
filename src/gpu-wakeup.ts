/**
 * GPU-PC Wake-on-LAN + Health Check + Fallback
 *
 * Stellt sicher, dass das lokale 14B-Modell (Ollama auf GPU-PC) verfuegbar ist.
 * Falls nicht: WoL Magic Packet senden, warten, oder auf Mistral API fallen.
 *
 * Verwendung:
 *   - Pre-Flight 10 Minuten vor naechtlichen Cron-Jobs (01:50)
 *   - Vor jedem Inception/autoDream-Run
 *   - Manuell via API: POST /gpu/wakeup
 *
 * Sends WoL magic packets to wake a GPU machine running Ollama.
 */

import { createSocket } from "dgram";

// ─── Types ─────────────────────────────────────────────────────

export interface LLMEndpoint {
  type: "ollama" | "mistral";
  url: string;
  model: string;
  apiKey?: string;
}

export interface WakeupResult {
  endpoint: LLMEndpoint;
  wakeupSent: boolean;
  waitedSeconds: number;
  fallback: boolean;
  reason: string;
}

// ─── Constants ─────────────────────────────────────────────────

export const GPU_MAC_ADDRESS = process.env.GPU_MAC_ADDRESS || "00:00:00:00:00:00";
export const GPU_BROADCAST = process.env.GPU_BROADCAST || "255.255.255.255";
const HEALTH_CHECK_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_WAIT_S = 120;

const MISTRAL_API_URL = "https://api.mistral.ai/v1/chat/completions";
const MISTRAL_MODEL = "mistral-small-latest";

// ─── Wake-on-LAN: Magic Packet senden ─────────────────────────

export function sendWoL(macAddress: string, broadcast?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // Validate MAC address format (XX:XX:XX:XX:XX:XX or XX-XX-XX-XX-XX-XX or XXXXXXXXXXXX)
    if (!/^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$|^[0-9A-Fa-f]{12}$/.test(macAddress)) {
      reject(new Error(`Invalid MAC address format: ${macAddress}`));
      return;
    }
    const mac = macAddress.replace(/[:-]/g, "");
    if (mac.length !== 12) {
      reject(new Error(`Invalid MAC address: ${macAddress}`));
      return;
    }

    const macBuffer = Buffer.from(mac, "hex");
    const magic = Buffer.alloc(102);

    // 6 bytes 0xFF
    for (let i = 0; i < 6; i++) magic[i] = 0xff;
    // 16 Wiederholungen der MAC-Adresse
    for (let i = 0; i < 16; i++) macBuffer.copy(magic, 6 + i * 6);

    const socket = createSocket("udp4");
    socket.once("error", (err) => {
      socket.close();
      reject(err);
    });

    socket.bind(() => {
      socket.setBroadcast(true);
      socket.send(magic, 0, magic.length, 9, broadcast || GPU_BROADCAST, (err) => {
        socket.close();
        if (err) reject(err);
        else resolve();
      });
    });
  });
}

// ─── Health Check: Ist Ollama erreichbar? ──────────────────────

export async function checkOllamaHealth(
  url: string,
  timeout: number = HEALTH_CHECK_TIMEOUT_MS
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(`${url}/api/tags`, {
      method: "GET",
      signal: controller.signal,
    });

    if (!response.ok) return false;

    const data = (await response.json()) as any;
    // Ollama antwortet mit { models: [...] } wenn es laeuft
    return Array.isArray(data.models);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Pruefe ob ein bestimmtes Modell geladen ist ───────────────

export async function checkModelAvailable(
  url: string,
  model: string,
  timeout: number = HEALTH_CHECK_TIMEOUT_MS
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(`${url}/api/tags`, {
      method: "GET",
      signal: controller.signal,
    });

    if (!response.ok) return false;

    const data = (await response.json()) as any;
    const models: string[] = (data.models || []).map((m: any) => m.name || "");
    // Pruefe ob Modell verfuegbar (exakt oder als Prefix, z.B. "qwen2.5:14b" matched "qwen2.5:14b-instruct...")
    return models.some(
      (m) => m === model || m.startsWith(model.split(":")[0])
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Hauptfunktion: GPU-PC aufwecken oder Fallback ─────────────

export async function ensureLLMAvailable(options: {
  ollamaUrl: string;
  ollamaModel: string;
  gpuMacAddress?: string;
  mistralApiKey?: string;
  maxWaitSeconds?: number;
  preferLocal?: boolean;
}): Promise<WakeupResult> {
  const {
    ollamaUrl,
    ollamaModel,
    gpuMacAddress = GPU_MAC_ADDRESS,
    mistralApiKey = process.env.MISTRAL_API_KEY,
    maxWaitSeconds = DEFAULT_MAX_WAIT_S,
  } = options;

  // Bestimme ob wir lokal bevorzugen (nachts immer, tagsueber optional)
  const hour = new Date().getHours();
  const preferLocal = options.preferLocal ?? (hour >= 1 && hour <= 5);

  const mistralEndpoint: LLMEndpoint = {
    type: "mistral",
    url: MISTRAL_API_URL,
    model: MISTRAL_MODEL,
    apiKey: mistralApiKey,
  };

  const ollamaEndpoint: LLMEndpoint = {
    type: "ollama",
    url: ollamaUrl,
    model: ollamaModel,
  };

  // ── Step 1: Pruefe ob Ollama bereits erreichbar ist ────────

  console.log(`[gpu-wakeup] Pruefe Ollama auf ${ollamaUrl}...`);
  const alreadyUp = await checkOllamaHealth(ollamaUrl);

  if (alreadyUp) {
    console.log(`[gpu-wakeup] Ollama erreichbar — GPU-PC ist an`);
    return {
      endpoint: ollamaEndpoint,
      wakeupSent: false,
      waitedSeconds: 0,
      fallback: false,
      reason: "Ollama bereits erreichbar",
    };
  }

  // ── Step 2: Wenn wir lokal nicht bevorzugen → direkt Mistral ──

  if (!preferLocal) {
    console.log(`[gpu-wakeup] Tagesmodus — Mistral API als Fallback (kein WoL)`);
    return {
      endpoint: mistralEndpoint,
      wakeupSent: false,
      waitedSeconds: 0,
      fallback: true,
      reason: "Tagesmodus — Mistral bevorzugt (GPU-PC offline)",
    };
  }

  // ── Step 3: WoL Magic Packet senden ────────────────────────

  console.log(`[gpu-wakeup] Ollama nicht erreichbar — sende WoL an ${gpuMacAddress}...`);
  try {
    await sendWoL(gpuMacAddress);
    console.log(`[gpu-wakeup] WoL Magic Packet gesendet`);
  } catch (err: any) {
    console.error(`[gpu-wakeup] WoL-Fehler: ${err.message} — Fallback auf Mistral`);
    return {
      endpoint: mistralEndpoint,
      wakeupSent: false,
      waitedSeconds: 0,
      fallback: true,
      reason: `WoL-Fehler: ${err.message}`,
    };
  }

  // ── Step 4: Warten bis GPU-PC aufwacht ──────────────────────

  const startWait = Date.now();
  const maxWaitMs = maxWaitSeconds * 1000;
  let attempts = 0;

  while (Date.now() - startWait < maxWaitMs) {
    attempts++;
    const waited = Math.round((Date.now() - startWait) / 1000);
    console.log(`[gpu-wakeup] Warte auf GPU-PC... Versuch ${attempts} (${waited}s/${maxWaitSeconds}s)`);

    await sleep(POLL_INTERVAL_MS);

    const isUp = await checkOllamaHealth(ollamaUrl);
    if (isUp) {
      const totalWait = Math.round((Date.now() - startWait) / 1000);
      console.log(`[gpu-wakeup] GPU-PC aufgewacht nach ${totalWait}s!`);

      // Kurz warten damit Ollama vollstaendig geladen ist
      await sleep(3_000);

      return {
        endpoint: ollamaEndpoint,
        wakeupSent: true,
        waitedSeconds: totalWait,
        fallback: false,
        reason: `GPU-PC nach ${totalWait}s per WoL aufgewacht`,
      };
    }

    // Nach der Haelfte der Wartezeit: nochmal WoL senden (fuer den Fall dass das erste Packet verloren ging)
    if (attempts === Math.floor(maxWaitSeconds / POLL_INTERVAL_MS * 1000 / 2)) {
      console.log(`[gpu-wakeup] Retry WoL...`);
      try {
        await sendWoL(gpuMacAddress);
      } catch {
        // Ignorieren — wir versuchen es einfach weiter
      }
    }
  }

  // ── Step 5: Timeout → Fallback auf Mistral ──────────────────

  const totalWait = Math.round((Date.now() - startWait) / 1000);
  console.log(`[gpu-wakeup] Timeout nach ${totalWait}s — Fallback auf Mistral API`);

  if (!mistralApiKey) {
    console.error(`[gpu-wakeup] WARNUNG: Kein MISTRAL_API_KEY gesetzt — Fallback funktioniert nicht!`);
  }

  return {
    endpoint: mistralEndpoint,
    wakeupSent: true,
    waitedSeconds: totalWait,
    fallback: true,
    reason: `GPU-PC nicht aufgewacht nach ${totalWait}s — Mistral Fallback`,
  };
}

// ─── Helper: Ollama-Call mit Fallback auf Mistral ──────────────

export async function callLLM(
  prompt: string,
  endpoint: LLMEndpoint,
  options?: { timeout?: number; temperature?: number }
): Promise<{ text: string; cost: number }> {
  const timeout = options?.timeout ?? 120_000;
  const temperature = options?.temperature ?? 0.3;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    if (endpoint.type === "ollama") {
      const response = await fetch(`${endpoint.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: endpoint.model,
          messages: [{ role: "user", content: prompt }],
          stream: false,
          options: { temperature },
        }),
      });

      if (!response.ok) {
        throw new Error(`Ollama ${response.status}: ${await response.text()}`);
      }

      const data = (await response.json()) as any;
      return { text: data.message?.content?.trim() ?? "", cost: 0 };
    } else {
      // Mistral
      if (!endpoint.apiKey) {
        throw new Error("MISTRAL_API_KEY nicht gesetzt");
      }

      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: endpoint.model,
          messages: [{ role: "user", content: prompt }],
          temperature,
        }),
      });

      if (!response.ok) {
        throw new Error(`Mistral ${response.status}: ${await response.text()}`);
      }

      const data = (await response.json()) as any;
      return {
        text: data.choices?.[0]?.message?.content?.trim() ?? "",
        cost: 0.001, // ~0.001 EUR pro Call bei mistral-small
      };
    }
  } finally {
    clearTimeout(timer);
  }
}

// ─── Helper ────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

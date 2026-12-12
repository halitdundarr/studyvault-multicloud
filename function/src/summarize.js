import { GoogleAuth } from "google-auth-library";

const MAX_INPUT_CHARS = 30000;
const MAX_INLINE_PDF_BYTES = 7 * 1024 * 1024; // 7 MB safe limit for inlineData
const MAX_SUMMARY_CHARS = 2000;

const STOP_WORDS = new Set([
  // English
  "the", "and", "for", "that", "this", "with", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "can", "will", "into", "about", "more",
  "also", "such", "their", "there", "these", "those", "which", "when", "where",
  "what", "who", "how", "why", "its", "our", "your", "they", "them", "been",
  "being", "over", "under", "between", "through", "each", "other", "some",
  "only", "than", "then", "very", "most", "many", "much", "all", "any", "use",
  "used", "using", "may", "might", "must", "should", "could", "would",
  // Turkish
  "bir", "ve", "ile", "için", "icin", "olan", "olarak", "daha", "çok", "cok",
  "gibi", "kadar", "sonra", "önce", "once", "ancak", "fakat", "veya", "ya",
  "hem", "ise", "ama", "her", "tüm", "tum", "bazı", "bazi", "diğer", "diger",
  "kendi", "üzerinde", "uzerinde", "içinde", "icinde", "göre", "gore", "olan",
  "olduğu", "oldugu", "eden", "edilen", "yapılan", "yapilan", "bunu", "bunun",
  "şekilde", "sekilde", "tarafından", "tarafindan", "arasında", "arasinda",
]);

const SUMMARY_PROMPT = [
  "You are an academic study assistant summarizing a university lecture note or document.",
  "Write a clear, accurate, concise summary in the SAME language as the document (e.g. Turkish if the document is in Turkish, English if in English).",
  "Ignore cover-page metadata such as university/faculty names, course codes, instructor names, dates, and slide numbers.",
  "Focus on the core topics, key concepts, definitions, and main takeaways.",
  "Format strictly as plain text (NO markdown bold **, NO # headings):",
  "- First line: 1 short overview sentence stating what the document covers.",
  "- Then 3 to 4 concise bullet points starting with '• '.",
  "Keep the entire summary under 900 characters.",
].join("\n");

let cachedAuth;
function getGoogleAuth() {
  if (!cachedAuth) {
    cachedAuth = new GoogleAuth({
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });
  }
  return cachedAuth;
}

/**
 * Samples beginning, middle, and end of very long documents so Vertex AI
 * sees topics across the entire slide deck instead of only the opening pages.
 */
export function sampleDocumentText(text, maxChars = MAX_INPUT_CHARS) {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) return cleaned;

  const headLen = Math.floor(maxChars * 0.54);
  const midLen = Math.floor(maxChars * 0.23);
  const tailLen = maxChars - headLen - midLen;

  const midStart = Math.floor((cleaned.length - midLen) / 2);
  return [
    cleaned.slice(0, headLen).trimEnd(),
    "[...middle section...]",
    cleaned.slice(midStart, midStart + midLen).trim(),
    "[...final section...]",
    cleaned.slice(-tailLen).trimStart(),
  ].join("\n\n");
}

/**
 * Truncates text cleanly at a word boundary without cutting words in half.
 */
export function truncateAtWordBoundary(text, maxChars) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(0, Math.max(1, maxChars - 3));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > maxChars * 0.6 ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-\s]+$/, "")}...`;
}

/**
 * Strips stray markdown formatting from LLM output so it renders cleanly as plain text.
 */
export function cleanSummaryOutput(text) {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Smart extractive fallback summarizer when Vertex AI is not configured or fails.
 * Skips short cover-page noise and picks the highest-information sentences in order.
 */
export function buildExtractiveSummary(rawText, maxChars = 480) {
  const prepared = rawText
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();

  if (!prepared) {
    return "No extractable text found in this document.";
  }

  // Split by sentence endings or newlines (useful for slide decks)
  const rawSegments = prepared
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  // Filter out slide numbers, bare dates, and tiny metadata lines when longer content exists
  const candidateSegments = rawSegments.filter((seg) => {
    const words = seg.split(" ").filter((w) => /[a-zA-Z0-9\u00C0-\u024F\u0400-\u04FF]/.test(w));
    if (words.length < 5) return false;
    if (/^(page|slide|sayfa)\s*\d+/i.test(seg)) return false;
    if (/^\d+\s*\/\s*\d+$/.test(seg)) return false;
    return true;
  });

  const segments = candidateSegments.length > 0 ? candidateSegments : rawSegments;

  // Build term frequency map across the document
  const freq = new Map();
  for (const seg of segments) {
    const tokens = seg.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
    for (const token of tokens) {
      if (!STOP_WORDS.has(token)) {
        freq.set(token, (freq.get(token) ?? 0) + 1);
      }
    }
  }

  // Score each segment by average informative term weight (with slight preference for non-cover body)
  const scored = segments.map((text, index) => {
    const tokens = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
    const informative = tokens.filter((t) => !STOP_WORDS.has(t));
    if (informative.length === 0) return { text, index, score: 0 };

    const uniqueTokens = new Set(informative);
    let score = 0;
    for (const t of uniqueTokens) {
      score += freq.get(t) ?? 0;
    }
    score = score / Math.sqrt(informative.length);

    // Slight penalty for the very first line if there are many segments (often a cover title)
    if (index === 0 && segments.length > 4 && text.length < 70) {
      score *= 0.6;
    }

    return { text, index, score };
  });

  // Pick top sentences up to maxChars, then restore original reading order
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const chosen = [];
  let totalLen = 0;

  for (const item of ranked) {
    if (chosen.length >= 3) break;
    const addition = item.text.length + (chosen.length > 0 ? 1 : 0);
    if (chosen.length > 0 && totalLen + addition > maxChars) continue;
    chosen.push(item);
    totalLen += addition;
  }

  chosen.sort((a, b) => a.index - b.index);
  const combined = chosen.map((c) => c.text).join(" ");
  return truncateAtWordBoundary(combined || prepared.replace(/\s+/g, " "), maxChars);
}

/**
 * Generates an AI summary using Google Cloud Vertex AI (Gemini Flash).
 * Supports both extracted text and direct PDF inlineData (for scanned PDFs).
 * Returns null if Vertex AI is not configured so callers can fall back cleanly.
 */
export async function summarizeWithVertexAI({
  text = "",
  pdfBuffer = null,
  projectId = process.env.GCP_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "",
  location = process.env.VERTEX_LOCATION || process.env.GCP_LOCATION || "global",
  model = process.env.VERTEX_MODEL || "gemini-3-flash-preview",
  fetchImpl = fetch,
  getAccessToken,
} = {}) {
  if (!projectId) {
    return null;
  }

  const trimmedText = text.trim();
  const canUseInlinePdf =
    !trimmedText &&
    pdfBuffer &&
    pdfBuffer.length > 0 &&
    pdfBuffer.length <= MAX_INLINE_PDF_BYTES;

  if (!trimmedText && !canUseInlinePdf) {
    return null;
  }

  const token = getAccessToken
    ? await getAccessToken()
    : await (await getGoogleAuth().getClient()).getAccessToken().then((r) => r?.token);

  if (!token) {
    throw new Error("Unable to acquire GCP access token for Vertex AI");
  }

  const parts = canUseInlinePdf
    ? [
        {
          inlineData: {
            mimeType: "application/pdf",
            data: Buffer.from(pdfBuffer).toString("base64"),
          },
        },
        { text: SUMMARY_PROMPT },
      ]
    : [
        {
          text: `${SUMMARY_PROMPT}\n\n--- DOCUMENT CONTENT ---\n${sampleDocumentText(trimmedText)}`,
        },
      ];

  const apiHost =
    location === "global"
      ? "aiplatform.googleapis.com"
      : `${location}-aiplatform.googleapis.com`;

  const endpoint = `https://${apiHost}/v1/projects/${encodeURIComponent(
    projectId
  )}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 1024,
      },
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Vertex AI request failed (${response.status}): ${errText.slice(0, 300)}`);
  }

  const payload = await response.json();
  const candidateText = payload?.candidates?.[0]?.content?.parts
    ?.filter((p) => !p.thought)
    .map((p) => p.text ?? "")
    .join("")
    .trim();

  if (!candidateText) {
    throw new Error("Vertex AI returned an empty summary");
  }

  return truncateAtWordBoundary(cleanSummaryOutput(candidateText), MAX_SUMMARY_CHARS);
}

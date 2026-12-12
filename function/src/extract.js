import { extractText, getDocumentProxy } from "unpdf";
import { buildExtractiveSummary, summarizeWithVertexAI } from "./summarize.js";

/**
 * Extracts page count, word count, and an AI-generated (Vertex AI Gemini)
 * or smart extractive fallback summary from a PDF or plain text buffer.
 */
export async function extractDocumentMetadata(buffer, contentType = "", options = {}) {
  const isPdf =
    contentType.toLowerCase().includes("pdf") ||
    buffer.subarray(0, 4).toString("ascii") === "%PDF";

  let rawText = "";
  let pageCount = 1;

  if (isPdf) {
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    pageCount = pdf.numPages;
    const { text } = await extractText(pdf, { mergePages: false });
    rawText = Array.isArray(text) ? text.join("\n\n") : String(text ?? "");
  } else {
    rawText = buffer.toString("utf8");
    pageCount = Math.max(1, Math.ceil(rawText.split(/\r?\n/).length / 45));
  }

  const normalizedForCount = rawText.replace(/\s+/g, " ").trim();
  const words = normalizedForCount ? normalizedForCount.split(" ").filter(Boolean) : [];
  const wordCount = words.length;

  const summarizer = options.summarizer ?? summarizeWithVertexAI;
  let summary = null;

  try {
    summary = await summarizer({
      text: rawText,
      pdfBuffer: isPdf ? buffer : null,
    });
  } catch (err) {
    console.warn("[extractDocumentMetadata] Vertex AI summarization failed, using extractive fallback:", err);
  }

  if (!summary) {
    summary = buildExtractiveSummary(rawText);
  }

  return { pageCount, wordCount, summary };
}

/**
 * Parses `notes/<noteId>/<fileName>` GCS object paths.
 */
export function parseNoteIdFromPath(objectName = "") {
  const parts = objectName.split("/");
  if (parts.length < 3 || parts[0] !== "notes" || !parts[1]) {
    return null;
  }
  return parts[1];
}

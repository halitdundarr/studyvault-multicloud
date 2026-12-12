import assert from "node:assert/strict";
import test from "node:test";
import { extractDocumentMetadata, parseNoteIdFromPath } from "./extract.js";
import {
  buildExtractiveSummary,
  cleanSummaryOutput,
  sampleDocumentText,
  summarizeWithVertexAI,
  truncateAtWordBoundary,
} from "./summarize.js";

test("parseNoteIdFromPath extracts note ID from valid path", () => {
  assert.equal(
    parseNoteIdFromPath("notes/abc-123/week1-slides.pdf"),
    "abc-123"
  );
  assert.equal(parseNoteIdFromPath("other/abc-123/file.pdf"), null);
  assert.equal(parseNoteIdFromPath("notes/"), null);
});

test("extractDocumentMetadata computes wordCount and uses AI summary when available", async () => {
  const sample = Buffer.from(
    "Cloud Computing Week 4: Multi-cloud architectures connect Azure and GCP securely using OIDC and secret managers.",
    "utf8"
  );
  const result = await extractDocumentMetadata(sample, "text/plain", {
    summarizer: async () =>
      "This note explains secure multi-cloud connectivity between Azure and GCP.\n• Uses OIDC instead of static keys.\n• Stores secrets in cloud secret managers.",
  });
  assert.equal(result.pageCount, 1);
  assert.equal(result.wordCount, 16);
  assert.match(result.summary, /multi-cloud connectivity/);
  assert.match(result.summary, /• Uses OIDC/);
});

test("extractDocumentMetadata falls back to extractive summary when Vertex AI fails", async () => {
  const sample = Buffer.from(
    [
      "CSE 415",
      "Page 1",
      "Distributed systems replicate state across multiple nodes to achieve fault tolerance and high availability.",
      "Consensus protocols such as Raft and Paxos ensure nodes agree on the same replicated log even when network partitions occur.",
      "Page 2",
      "Vector clocks and Lamport timestamps help distributed systems reason about causality without synchronized physical clocks.",
    ].join("\n"),
    "utf8"
  );
  const result = await extractDocumentMetadata(sample, "text/plain", {
    summarizer: async () => {
      throw new Error("Simulated Vertex outage");
    },
  });
  assert.equal(result.pageCount, 1);
  assert.ok(result.wordCount > 30);
  assert.doesNotMatch(result.summary, /^CSE 415/);
  assert.match(result.summary, /Distributed systems|Consensus protocols/);
});

test("buildExtractiveSummary skips cover metadata and preserves word boundaries", () => {
  const text = [
    "Spring 2026",
    "Slide 1",
    "Kubernetes orchestrates containerized workloads across clusters with automatic scaling and self-healing.",
    "Pods are the smallest deployable units in Kubernetes and share networking and storage resources.",
  ].join("\n");
  const summary = buildExtractiveSummary(text, 140);
  assert.doesNotMatch(summary, /Spring 2026/);
  assert.doesNotMatch(summary, /Slide 1/);
  assert.ok(summary.length <= 140);
});

test("summarizeWithVertexAI calls Vertex endpoint and cleans markdown output", async () => {
  let calledUrl = "";
  let calledBody = null;

  const mockFetch = async (url, init) => {
    calledUrl = url;
    calledBody = JSON.parse(init.body);
    return {
      ok: true,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: "## Overview\n**Cloud Security** covers IAM and OIDC.\n- Least privilege access\n- Zero static keys",
                  },
                ],
              },
            },
          ],
        };
      },
    };
  };

  const summary = await summarizeWithVertexAI({
    text: "Cloud security principles include least privilege IAM and OIDC workload identity.",
    projectId: "test-project",
    location: "europe-west1",
    model: "gemini-2.5-flash",
    fetchImpl: mockFetch,
    getAccessToken: async () => "fake-gcp-token",
  });

  assert.equal(
    calledUrl,
    "https://europe-west1-aiplatform.googleapis.com/v1/projects/test-project/locations/europe-west1/publishers/google/models/gemini-2.5-flash:generateContent"
  );
  assert.ok(calledBody.contents[0].parts[0].text.includes("least privilege IAM"));
  assert.equal(
    summary,
    "Overview\nCloud Security covers IAM and OIDC.\n• Least privilege access\n• Zero static keys"
  );
});

test("summarizeWithVertexAI sends inline PDF when text is empty (scanned PDF)", async () => {
  let sentParts = null;
  const mockFetch = async (_url, init) => {
    sentParts = JSON.parse(init.body).contents[0].parts;
    return {
      ok: true,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [{ text: "Scanned lecture notes covering TCP congestion control." }],
              },
            },
          ],
        };
      },
    };
  };

  const summary = await summarizeWithVertexAI({
    text: "",
    pdfBuffer: Buffer.from("%PDF-1.4 fake scanned bytes"),
    projectId: "test-project",
    fetchImpl: mockFetch,
    getAccessToken: async () => "fake-gcp-token",
  });

  assert.equal(sentParts[0].inlineData.mimeType, "application/pdf");
  assert.match(summary, /TCP congestion control/);
});

test("utility helpers sample long text, clean markdown, and truncate cleanly", () => {
  const longText = "A".repeat(20000) + "B".repeat(20000);
  const sampled = sampleDocumentText(longText, 1000);
  assert.ok(sampled.includes("[...middle section...]"));
  assert.ok(sampled.includes("[...final section...]"));

  assert.equal(
    truncateAtWordBoundary("Hello world from StudyVault platform", 20),
    "Hello world from..."
  );
  assert.equal(cleanSummaryOutput("**Bold** and\n- bullet"), "Bold and\n• bullet");
});

import { pathToFileURL } from "node:url";
import path from "node:path";
import type { CheckReport } from "./checks.ts";
import type { DoctorReport } from "./doctor.ts";
import { visible } from "./store.ts";

type Result = { id: string; level: "error" | "warning" | "note"; message: string; file?: string | null; line?: number | null };

function artifact(file: string) {
  if (path.isAbsolute(file)) return { uri: pathToFileURL(file).href };
  const parts = file.split(/[\\/]/).map(encodeURIComponent);
  if (parts[0] === "~") return { uri: parts.slice(1).join("/"), uriBaseId: "HOME" };
  return { uri: parts.join("/") };
}

function sarif(name: string, version: number | undefined, findings: Result[], home?: string) {
  const ids = [...new Set(findings.map(({ id }) => id))].sort();
  const ruleIndices = new Map(ids.map((id, index) => [id, index]));
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: { driver: { name, ...(version === undefined ? {} : { version: String(version) }), rules: ids.map((id) => ({ id })) } },
      ...(home === undefined ? {} : { originalUriBaseIds: { HOME: { uri: pathToFileURL(path.resolve(home) + path.sep).href } } }),
      results: findings.map(({ id, message, level, file, line }) => ({
        ruleId: id,
        ruleIndex: ruleIndices.get(id),
        level,
        message: { text: visible(message) },
        ...(file ? { locations: [{ physicalLocation: { artifactLocation: artifact(file), ...(line ? { region: { startLine: line } } : {}) } }] } : {}),
      })),
    }],
  };
}

export function checkSarif(report: CheckReport) {
  return sarif("packdeck check", report.version, [
    ...report.findings.map((finding): Result => ({ ...finding, id: finding.rule, level: finding.blocking ? "error" : "warning" })),
    ...report.aiFindings.map((finding): Result => ({ ...finding, id: `ai-${finding.review}/${finding.rule}`, level: "warning" })),
  ]);
}

export function doctorSarif(report: DoctorReport, home?: string) {
  return sarif("packdeck doctor", undefined, report.findings.map((finding): Result => ({ ...finding, id: finding.kind, level: finding.severity === "info" ? "note" : finding.severity })), home);
}

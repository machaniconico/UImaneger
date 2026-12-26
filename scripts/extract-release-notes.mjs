import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/**
 * @param {string} changelogMarkdown
 * @param {string} tag
 * @returns {string | null}
 */
export function extractReleaseNotes(changelogMarkdown, tag) {
  const version = tag.replace(/^v/, "");
  if (!version || version === "Unreleased") return null;

  const lines = changelogMarkdown.split(/\r?\n/);
  const versionHeading = /^## \[([^\]]+)\](?: - \d{4}-\d{2}-\d{2})?[ \t]*$/;
  const heading = lines.findIndex((line) => versionHeading.exec(line)?.[1] === version);
  if (heading === -1) return null;

  const start = heading + 1;
  let end = lines.findIndex((line, index) => index >= start && line.startsWith("## "));
  if (end === -1) {
    end = lines.length;
    const linkReference = /^\[[^\]]+\]:[ \t]*\S/;
    while (end > start && (!lines[end - 1].trim() || linkReference.test(lines[end - 1]))) {
      end--;
    }
  }

  return lines.slice(start, end).join("\n").trim() || null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        changelog: { type: "string", default: "CHANGELOG.md" },
        out: { type: "string" },
      },
    });
    const [tag] = positionals;
    if (!tag || positionals.length !== 1) {
      throw new Error("Usage: node scripts/extract-release-notes.mjs <tag> [--changelog <file>] [--out <file>]");
    }

    const notes = extractReleaseNotes(readFileSync(values.changelog, "utf8"), tag);
    if (notes === null) {
      process.exitCode = 2;
    } else if (values.out !== undefined) {
      writeFileSync(values.out, `${notes}\n`, "utf8");
    } else {
      writeFileSync(process.stdout.fd, `${notes}\n`, "utf8");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeFileSync(process.stderr.fd, `${message}\n`, "utf8");
    process.exitCode = 1;
  }
}

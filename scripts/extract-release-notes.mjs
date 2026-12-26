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
  const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const thematicBreak = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const listItem = /^ {0,3}(?:[-+*]|\d{1,9}[.)])( +|$)/;
  const listIndents = [];
  let start = -1;
  let end = lines.length;
  let fence = "";
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;

    let extraColumns = 0;
    const expanded = line.replace(/\t/g, (_, offset) => {
      const width = 4 - (offset + extraColumns) % 4;
      extraColumns += width - 1;
      return " ".repeat(width);
    });
    const indent = /^ */.exec(expanded)[0].length;
    let contentIndent = listIndents.at(-1) ?? 0;
    if (indent < contentIndent) {
      // A dedent ends a list item's fence. Process this line in the outer container.
      fence = "";
      while (indent < contentIndent) {
        listIndents.pop();
        contentIndent = listIndents.at(-1) ?? 0;
      }
    }

    let content = expanded.slice(contentIndent);
    if (fence) {
      const marker = fenceLine.exec(content);
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = "";
      }
      continue;
    }

    if (thematicBreak.test(content)) continue;
    for (let item = listItem.exec(content); item; item = listItem.exec(content)) {
      const padding = item[1].length;
      const markerWidth = item[0].length - padding;
      const itemIndent = markerWidth + (padding <= 4 && item[0].length < content.length ? padding : 1);
      contentIndent += itemIndent;
      listIndents.push(contentIndent);
      content = content.slice(itemIndent);
    }
    const marker = fenceLine.exec(content);
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    if (start === -1) {
      if (versionHeading.exec(line)?.[1] === version) start = index + 1;
    } else if (line.startsWith("## ")) {
      end = index;
      break;
    }
  }
  if (start === -1) return null;

  if (end === lines.length && !fence) {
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

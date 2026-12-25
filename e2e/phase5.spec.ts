import { readFile } from "node:fs/promises";
import { crc32, deflateSync } from "node:zlib";
import { expect, type Page } from "@playwright/test";
import { editedHeading, originalHeading, relFile, test } from "./fixtures";

const heading = (page: Page, text: string, preview: "編集前" | "変更後" = "変更後") =>
  page.getByTitle(preview + "プレビュー").contentFrame().getByRole("heading", { name: text, exact: true });

async function openSample(page: Page, app: { url: string; sample: string }) {
  await page.goto(app.url);
  await expect(page.getByText("API key OK", { exact: true }).first()).toBeVisible();
  await page.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }).fill(app.sample);
  await page.getByRole("button", { name: "開く", exact: true }).click();
  await expect(heading(page, originalHeading, "編集前")).toBeVisible();
  await expect(heading(page, originalHeading)).toBeVisible();
}

async function selectHeading(page: Page, text: string, preview: "編集前" | "変更後" = "編集前") {
  await page.getByRole("button", { name: `ここから選択(${preview})` }).click();
  await expect(page.getByTitle(preview + "プレビュー").contentFrame().locator("html")).toHaveCSS("cursor", "crosshair");
  await heading(page, text, preview).click();
  await expect(page.getByText("<h1>", { exact: true })).toBeVisible();
}

async function selectEditableHeading(page: Page, fileName: string, text: string, preview: "編集前" | "変更後" = "編集前") {
  const lines = (await readFile(fileName, "utf8")).split("\n");
  const lineIndex = lines.findIndex(line => line.includes("<h1") && line.includes(`>${text}</h1>`));
  expect(lineIndex, "the selected sample heading has a static source location").toBeGreaterThanOrEqual(0);
  const source = { fileName, lineNumber: lineIndex + 1, columnNumber: lines[lineIndex].indexOf("<h1") + 1 };

  // React 19 omits the legacy source metadata. Provide it on this fixture's
  // heading fiber so the real inspector can send the location during selection.
  await heading(page, text, preview).evaluate((element, source) => {
    const key = Object.keys(element).find(name => name.startsWith("__reactFiber$"));
    if (!key) throw new Error("The sample heading has no React fiber");
    const fiber = (element as unknown as Record<string, object>)[key];
    Object.defineProperty(Object.getPrototypeOf(fiber), "_debugSource", {
      configurable: true,
      get(this: { stateNode: unknown }) {
        return this.stateNode === element ? source : undefined;
      },
    });
  }, source);
  await selectHeading(page, text, preview);
  await expect(page.getByText(`“${text}”`, { exact: true })).toBeVisible();
}

async function proposeQuickEdit(page: Page, oldText: string, newText: string) {
  const quickEdit = page.getByRole("button", { name: "即時編集 (LLM不要)" });
  await expect(quickEdit).toBeVisible();
  await quickEdit.click();
  await expect(page.getByRole("textbox", { name: "置換前の文言" })).toHaveValue(oldText);
  await page.getByRole("textbox", { name: "置換後の文言" }).fill(newText);
  await page.getByRole("button", { name: "即時差分を作成" }).click();
  await expect(page.getByRole("button", { name: "承認して適用" })).toBeEnabled();
}

async function approve(page: Page, text: string) {
  await page.getByRole("button", { name: "承認して適用" }).click();
  await expect(page.getByRole("button", { name: "承認して適用" })).toBeHidden();
  await expect(heading(page, text)).toBeVisible();
}

test("applies a built-in recipe and saves, reloads and deletes a custom recipe", async ({ app, page }) => {
  await openSample(page, app);
  await selectHeading(page, originalHeading);

  const instruction = page.getByRole("textbox", { name: "編集指示" });
  const trigger = page.getByRole("button", { name: "レシピ", exact: true });
  const picker = page.getByRole("dialog", { name: "編集レシピ" });
  const builtin = picker.getByRole("button", { name: "余白と整列", exact: true });
  const title = "見出しの調整";
  const customInstruction = "見出しの下に余白を追加してください。";
  const custom = picker.getByRole("button", { name: title, exact: true });

  await trigger.click();
  await builtin.click();
  await expect(picker).toBeHidden();
  await expect(instruction).toHaveValue("既存の余白トークンを使い、関連する要素の間隔と見出し・本文の開始位置を揃えてください。");

  await instruction.fill(customInstruction);
  await trigger.click();
  await picker.getByRole("textbox", { name: "レシピのタイトル" }).fill(title);
  await picker.getByRole("button", { name: "保存", exact: true }).click();
  await expect(custom).toBeVisible();

  await trigger.click();
  await expect(picker).toBeHidden();
  await trigger.click();
  await expect(custom).toContainText(customInstruction);
  await picker.getByRole("button", { name: `${title} を削除` }).click();
  await expect(custom).toHaveCount(0);
  await trigger.click();
  await trigger.click();
  await expect(builtin).toBeVisible();
  await expect(custom).toHaveCount(0);
});

test("previews a deterministic Quick Edit, applies it through HMR and undoes it without an LLM", async ({ app, page }) => {
  await openSample(page, app);
  const live = page.getByTitle("変更後プレビュー").contentFrame();
  await live.getByRole("button", { name: "カウント: 0", exact: true }).click();
  await selectEditableHeading(page, app.file, originalHeading);
  await proposeQuickEdit(page, originalHeading, editedHeading);

  await expect(page.locator("pre").getByText(/^-.+サンプルアプリ<\/h1>$/)).toBeVisible();
  await expect(page.locator("pre").getByText(/^\+.+ブラウザE2Eで編集済み<\/h1>$/)).toBeVisible();
  expect(await readFile(app.file, "utf8")).toBe(app.original);
  await expect(heading(page, originalHeading)).toBeVisible();
  expect(app.requests).toHaveLength(0);

  await approve(page, editedHeading);
  expect(await readFile(app.file, "utf8")).toBe(app.edited);
  await expect(live.getByRole("button", { name: "カウント: 1", exact: true })).toBeVisible();
  await expect(heading(page, originalHeading, "編集前")).toBeVisible();

  const undo = page.getByRole("button", { name: "↩ undo (1)" });
  await undo.click();
  await expect(page.getByRole("log").getByText(`↩ ${relFile} を元に戻しました`, { exact: true })).toBeVisible();
  await expect(undo).toBeHidden();
  expect(await readFile(app.file, "utf8")).toBe(app.original);
  await expect(heading(page, originalHeading)).toBeVisible();
  await expect(live.getByRole("button", { name: "カウント: 1", exact: true })).toBeVisible();
  expect(app.requests).toHaveLength(0);
});

test("restores the file and live preview to a checkpoint after confirmation", async ({ app, page }) => {
  const checkpointName = "最初の見出し変更";
  const secondHeading = "二回目の見出し変更";
  const secondVersion = app.edited.replace(editedHeading, secondHeading);
  const history = page.getByRole("tab", { name: "履歴" });
  const checkpoints = page.getByRole("region", { name: "チェックポイント" });
  const entry = checkpoints.getByRole("listitem").filter({ hasText: checkpointName });

  await openSample(page, app);
  await selectEditableHeading(page, app.file, originalHeading);
  await proposeQuickEdit(page, originalHeading, editedHeading);
  await approve(page, editedHeading);
  expect(await readFile(app.file, "utf8")).toBe(app.edited);

  await history.click();
  await checkpoints.getByRole("textbox", { name: "チェックポイント名" }).fill(checkpointName);
  await checkpoints.getByRole("button", { name: "作成", exact: true }).click();
  await expect(entry).toBeVisible();

  await page.getByRole("tab", { name: "編集" }).click();
  await selectEditableHeading(page, app.file, editedHeading, "変更後");
  await proposeQuickEdit(page, editedHeading, secondHeading);
  await approve(page, secondHeading);
  expect(await readFile(app.file, "utf8")).toBe(secondVersion);

  await history.click();
  await entry.getByRole("button", { name: "復元", exact: true }).click();
  await expect(entry.getByText(`「${checkpointName}」以降の編集をまとめて取り消しますか？`)).toBeVisible();
  expect(await readFile(app.file, "utf8")).toBe(secondVersion);
  await expect(heading(page, secondHeading)).toBeVisible();
  await entry.getByRole("button", { name: "復元を確定", exact: true }).click();
  await expect(checkpoints.getByRole("status")).toHaveText("1 手戻しました。");
  expect(await readFile(app.file, "utf8")).toBe(app.edited);
  await expect(heading(page, editedHeading)).toBeVisible();
  await expect(heading(page, secondHeading)).toHaveCount(0);
});

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function twoPixelPng(red: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8; // bits per channel
  header[9] = 6; // RGBA
  const scanline = Buffer.from([0, red, 0, 0, 255, 0, 0, 0, 255]); // no filter, then two pixels
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanline)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("compares uploaded PNGs and draws the changed pixel in the heatmap", async ({ app, page }) => {
  await openSample(page, app);
  const trigger = page.getByRole("button", { name: "差分ヒートマップ" });
  await trigger.click();
  const modal = page.getByRole("dialog", { name: "差分ヒートマップ" });
  for (const [side, red] of [["Before", 0], ["After", 255]] as const) {
    await modal.getByLabel(side + " 画像").setInputFiles({
      name: side + ".png", mimeType: "image/png", buffer: twoPixelPng(red),
    });
  }

  await expect(modal.getByText("50.00%", { exact: true })).toBeVisible();
  await expect(modal.getByText(/変化画素数 1 \/ 2/)).toBeVisible();
  const base = modal.locator('canvas[aria-label="After"]');
  const heatmap = modal.locator('canvas[aria-label="差分"]');
  for (const canvas of [base, heatmap]) {
    await expect(canvas).toBeVisible();
    await expect(canvas).toHaveAttribute("width", "2");
    await expect(canvas).toHaveAttribute("height", "1");
  }
  expect(await base.evaluate((canvas: HTMLCanvasElement) =>
    Array.from(canvas.getContext("2d")!.getImageData(0, 0, 2, 1).data),
  )).toEqual([255, 0, 0, 255, 0, 0, 0, 255]);
  expect(await heatmap.evaluate((canvas: HTMLCanvasElement) =>
    Array.from(canvas.getContext("2d")!.getImageData(0, 0, 2, 1).data),
  )).toEqual([239, 68, 68, 255, 0, 0, 0, 0]);

  await modal.getByRole("button", { name: "閉じる" }).click();
  await expect(modal).toBeHidden();
  await expect(trigger).toBeFocused();
});

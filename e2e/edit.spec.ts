import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { apiKey, editedHeading, model, originalHeading, relFile, test } from "./fixtures";

const instruction = `見出しを「${editedHeading}」に変更して`;

test("opens, selects, proposes, applies and undoes an edit with live HMR", async ({ app, page, context }) => {
  const before = page.frameLocator('iframe[title="編集前プレビュー"]');
  const live = page.frameLocator('iframe[title="変更後プレビュー"]');
  const log = page.getByRole("log");
  const input = page.getByRole("textbox", { name: "編集指示" });
  const apply = page.getByRole("button", { name: "承認して適用" });
  const undo = page.getByRole("button", { name: "↩ undo (1)" });

  await test.step("Open the temporary sample and render both previews", async () => {
    await page.goto(app.url);
    await expect(page.getByText("API key OK", { exact: true }).first()).toBeVisible();
    await expect(input).toBeDisabled();
    await page.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }).fill(app.sample);
    await page.getByRole("button", { name: "開く", exact: true }).click();
    await expect(page.getByText("sample-app · Vite", { exact: true })).toBeVisible();
    await expect(before.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
    await expect(live.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
  });

  await test.step("Select the heading with the keyboard only", async () => {
    await page.getByRole("button", { name: "要素を選択" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "選択中…" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText(/矢印キーで移動、Enter で選択、Esc で終了/)).toBeVisible();
    // inspector 側の初期候補(#root の div)通知を待ってから矢印移動する(macOS での先行キー欠落防止)
    await expect(page.locator('[aria-live="polite"]').filter({ hasText: /^div "/ })).toBeAttached();
    // 初期候補は #root。↓ で外側 div → カード → 見出しへ降りる。
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
    await expect(page.locator('[aria-live="polite"]').filter({ hasText: `h1 "${originalHeading}"` })).toBeAttached();
    await page.keyboard.press("Enter");
    await expect(page.getByText("<h1>", { exact: true })).toBeVisible();
    await expect(input).toBeEnabled();
    await expect(input).toBeFocused();
  });

  await test.step("Select the heading in the before iframe", async () => {
    await page.getByRole("button", { name: "要素を選択" }).click();
    await expect(page.getByRole("button", { name: "選択中…" })).toHaveAttribute("aria-pressed", "true");
    await expect(before.locator("html")).toHaveCSS("cursor", "crosshair");
    await before.getByRole("heading", { name: originalHeading, exact: true }).click();
    await expect(page.getByText("<h1>", { exact: true })).toBeVisible();
    await expect(page.getByText(`“${originalHeading}”`, { exact: true })).toBeVisible();
    await expect(input).toBeEnabled();
  });

  await test.step("Generate and display the diff without writing the file", async () => {
    await input.fill(instruction);
    await page.getByRole("button", { name: /^差分を生成/ }).click();
    await expect(log.getByText("差分の準備ができました。承認または却下してください。")).toBeVisible();
    await expect(page.getByText(relFile, { exact: true })).toBeVisible();
    await expect(page.locator("pre").getByText(/^-.+サンプルアプリ<\/h1>$/)).toBeVisible();
    await expect(page.locator("pre").getByText(/^\+.+ブラウザE2Eで編集済み<\/h1>$/)).toBeVisible();
    await expect(apply).toBeEnabled();
    expect(await readFile(app.file, "utf8")).toBe(app.original);
    await expect(live.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
  });

  await test.step("Inspect the proposal in isolation before approval", async () => {
    const trigger = page.getByRole("button", { name: "承認前プレビュー" });
    await trigger.click();
    const preview = page.frameLocator('iframe[title="承認前ライブプレビュー"]');
    await expect(preview.getByRole("heading", { name: editedHeading, exact: true })).toBeVisible();
    await expect(preview.locator("script[data-uim-inspector]")).toHaveCount(0);
    expect(await readFile(app.file, "utf8")).toBe(app.original);
    await expect(live.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  });

  // Vite は HMR で更新するため、適用・undo でも iframe は作り直さない。別タブ(observer)でも
  // 見出しの更新とカウンタの保持を確認し、Fast Refresh で反映されていることを示す。
  const observer = await context.newPage();
  const observerIframe = observer.locator('iframe[title="変更後プレビュー"]');
  const hmr = observerIframe.contentFrame();
  const connectedHmrHosts = new Set<string>();
  observer.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (payload === '{"type":"connected"}') {
        connectedHmrHosts.add(new URL(socket.url()).host);
      }
    });
  });
  await test.step("Prime React state in a second live preview", async () => {
    await observer.goto(app.url);
    await expect(hmr.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
    const previewHost = await observerIframe.evaluate((iframe: HTMLIFrameElement) =>
      new URL(iframe.src).host
    );
    await expect.poll(() => connectedHmrHosts.has(previewHost), {
      message: "Vite HMR is connected through the live preview proxy",
    }).toBe(true);
    await hmr.getByRole("button", { name: "カウント: 0", exact: true }).click();
    await expect(hmr.getByRole("button", { name: "カウント: 1", exact: true })).toBeVisible();
  });

  await test.step("Apply the diff and observe HMR in the live preview", async () => {
    await apply.click();
    await expect(log.getByText(`✓ ${relFile} に適用しました`, { exact: true })).toBeVisible();
    await expect(apply).toBeHidden();
    await expect(undo).toBeEnabled();
    expect(await readFile(app.file, "utf8")).toBe(app.edited);
    await expect(live.getByRole("heading", { name: editedHeading, exact: true })).toBeVisible();
    await expect(hmr.getByRole("heading", { name: editedHeading, exact: true })).toBeVisible();
    await expect(hmr.getByRole("button", { name: "カウント: 1", exact: true })).toBeVisible();
    await expect(before.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
  });

  await test.step("Undo the edit and observe HMR restoring the original heading", async () => {
    await undo.click();
    await expect(log.getByText(`↩ ${relFile} を元に戻しました`, { exact: true })).toBeVisible();
    await expect(undo).toBeHidden();
    expect(await readFile(app.file, "utf8")).toBe(app.original);
    await expect(live.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
    await expect(hmr.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
    await expect(hmr.getByRole("button", { name: "カウント: 1", exact: true })).toBeVisible();
  });

  await test.step("Verify the one Anthropic Messages request", async () => {
    expect(app.requests).toHaveLength(1);
    expect(app.requests[0]).toMatchObject({
      method: "POST",
      path: "/v1/messages",
      apiKey,
      body: {
        model,
        max_tokens: 64_000,
        stream: true,
        messages: [{ role: "user", content: expect.any(String) }],
      },
    });
    const prompt = app.requests[0].body.messages?.[0].content;
    expect(prompt).toContain(`# 対象ファイル: ${relFile}`);
    expect(prompt).toContain("- tag: h1");
    expect(prompt).toContain(`- text: ${originalHeading}`);
    expect(prompt).toContain(`# ユーザーの指示\n${instruction}`);
    expect(prompt).toContain(app.original);
  });
});

test("keeps the instruction box and apply controls reachable in a short, narrow viewport", async ({ app, page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  const connectedHmrHosts = new Set<string>();
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (payload === '{"type":"connected"}') {
        connectedHmrHosts.add(new URL(socket.url()).host);
      }
    });
  });
  await page.goto(app.url);
  await expect(page.getByText("API key OK", { exact: true }).first()).toBeVisible();

  const before = page.frameLocator('iframe[title="編集前プレビュー"]');
  const liveIframe = page.locator('iframe[title="変更後プレビュー"]');
  const live = page.frameLocator('iframe[title="変更後プレビュー"]');
  const log = page.getByRole("log");
  const input = page.getByRole("textbox", { name: "編集指示" });
  const generate = page.getByRole("button", { name: /^差分を生成/ });
  const apply = page.getByRole("button", { name: "承認して適用" });

  // プロジェクトを開き、狭い幅でもページを横スクロールせずタブから変更後の iframe に届くこと
  await page.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }).fill(app.sample);
  await page.getByRole("button", { name: "開く", exact: true }).click();
  await expect(page.getByText("sample-app · Vite", { exact: true })).toBeVisible();

  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scrollWidth).toBe(900);
  const tabs = page.getByRole("navigation", { name: "ペイン切替" });
  await tabs.getByRole("button", { name: "変更後" }).click();
  await liveIframe.scrollIntoViewIfNeeded();
  await expect(liveIframe).toBeInViewport();
  const liveBox = await liveIframe.boundingBox();
  expect(liveBox?.width ?? 0).toBeGreaterThan(200);
  await expect(live.getByRole("heading", { name: originalHeading, exact: true })).toBeVisible();
  const liveHost = await liveIframe.evaluate((iframe: HTMLIFrameElement) =>
    new URL(iframe.src).host
  );
  await expect.poll(() => connectedHmrHosts.has(liveHost), {
    message: "Vite HMR is connected through the live preview proxy",
  }).toBe(true);

  // 要素を選択し、側パネルは縦スクロールで指示入力と生成ボタンに届くこと
  await tabs.getByRole("button", { name: "操作" }).click();
  const selectBtn = page.getByRole("button", { name: "要素を選択" });
  await selectBtn.scrollIntoViewIfNeeded();
  await selectBtn.click();
  await before.getByRole("heading", { name: originalHeading, exact: true }).click();
  await expect(input).toBeEnabled();

  await input.scrollIntoViewIfNeeded();
  await generate.scrollIntoViewIfNeeded();
  await expect(input).toBeInViewport();
  await expect(generate).toBeInViewport();
  const box = await input.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThan(30);

  // 実際に差分生成→適用ボタンを押して適用まで完了できること
  await input.fill(instruction);
  await generate.click();
  await expect(log.getByText("差分の準備ができました。承認または却下してください。")).toBeVisible();
  await apply.scrollIntoViewIfNeeded();
  await expect(apply).toBeInViewport();
  await apply.click();
  await expect(log.getByText(`✓ ${relFile} に適用しました`, { exact: true })).toBeVisible();
  expect(await readFile(app.file, "utf8")).toBe(app.edited);

  await tabs.getByRole("button", { name: "変更後" }).click();
  await liveIframe.scrollIntoViewIfNeeded();
  await expect(live.getByRole("heading", { name: editedHeading, exact: true })).toBeVisible();
});

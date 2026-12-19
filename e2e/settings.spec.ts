import { expect } from "@playwright/test";
import { test } from "./fixtures";

test("LLM settings keyboard navigation, persistence and focus recovery", async ({ app, page }, testInfo) => {
  await page.goto(app.url);
  const opener = page.getByRole("button", { name: "LLM 設定を開く" });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "LLM 設定" });
  await expect(dialog.getByRole("radio", { name: "Anthropic" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByText("保存", { exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("radio", { name: "OpenAI" })).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("settings.png") });
  await dialog.getByLabel("API キー", { exact: true }).fill("local-test-key");
  await dialog.getByText("保存", { exact: true }).click();
  await expect(opener).toBeFocused();
  await expect(page.getByText("OpenAI", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("badge.png") });
  await page.setViewportSize({ width: 320, height: 540 });
  await opener.click();
  await expect(dialog.getByText("保存済みのキーを使用中")).toBeVisible();
  await expect(dialog.getByLabel("API キー", { exact: true })).toHaveValue("");
  await page.screenshot({ path: testInfo.outputPath("narrow.png") });
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

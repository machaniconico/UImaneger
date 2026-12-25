import { expect } from "@playwright/test";
import { test, originalHeading } from "./fixtures";

test("比較の境界・透過・選択と狭幅の固定枠", async ({ app, page }, testInfo) => {
  await page.goto(app.url);
  await expect(page.getByText("API key OK", { exact: true }).first()).toBeVisible();
  await page.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }).fill(app.sample);
  await page.getByRole("button", { name: "開く", exact: true }).click();
  const before = page.getByTitle("編集前プレビュー");
  const after = page.getByTitle("変更後プレビュー");
  for (const frame of [before, after]) {
    await expect(
      frame.contentFrame().getByRole("heading", { name: originalHeading })
    ).toBeVisible();
  }
  const mode = page.getByLabel("比較表示", { exact: true });
  const slider = page.getByRole("slider");
  await expect(mode).toHaveValue("side-by-side");
  await before
    .contentFrame()
    .locator("body")
    .evaluate((body) => {
      const input = document.createElement("input");
      input.value = "保持";
      body.append(input);
    });
  await mode.selectOption("wipe");
  await expect(slider).toBeEnabled();
  await slider.press("Home");
  await expect(slider).toHaveValue("0");
  await slider.press("ArrowRight");
  await expect(slider).toHaveValue("1");
  await slider.press("End");
  await expect(slider).toHaveValue("100");
  await slider.press("ArrowLeft");
  await expect(slider).toHaveValue("99");
  await slider.click();
  await expect(slider).toHaveValue(/^(49|50|51)$/);
  const box = (await before.boundingBox())!;
  expect(await after.boundingBox()).toEqual(box);
  const hit = (ratio: number) =>
    page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute("title"), {
      x: box.x + ratio * box.width,
      y: box.y + 20,
    });
  expect(await hit(0.25)).toBe("編集前プレビュー");
  expect(await hit(0.75)).toBe("変更後プレビュー");
  const handle = page.getByTestId("wipe-handle");
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(box.x + 0.23 * box.width, box.y + 50);
  await expect(before).toHaveCSS("pointer-events", "none");
  await expect(after).toHaveCSS("pointer-events", "none");
  await page.mouse.up();
  await expect(slider).toHaveValue("23");
  await expect(before).toHaveCSS("pointer-events", "auto");
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(box.x - 50, box.y);
  await expect(slider).toHaveValue("0");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(slider).toHaveValue("23");
  await mode.selectOption("opacity");
  await expect(after.locator("xpath=ancestor::section")).toHaveCSS("opacity", "0.5");
  await expect(before).toHaveCSS("pointer-events", "none");
  await slider.press("Home");
  expect(await hit(0.75)).toBe("編集前プレビュー");
  await slider.press("End");
  expect(await hit(0.25)).toBe("変更後プレビュー");
  await mode.selectOption("wipe");
  await page.getByRole("button", { name: "ここから選択(変更後)" }).click();
  await expect(after.contentFrame().locator("html")).toHaveCSS("cursor", "crosshair");
  await expect(mode).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(slider).toHaveValue("23");
  await expect(page.getByRole("button", { name: "要素を選択" })).toBeFocused();
  await expect(before.contentFrame().locator("input").last()).toHaveValue("保持");

  await after
    .contentFrame()
    .getByRole("heading", { name: originalHeading })
    .evaluate((element) => {
      element.style.color = "#4f46e5";
    });
  for (const width of [1024, 1023, 390, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 480 : 800 });
    if (width < 1024) await page.getByRole("button", { name: "比較", exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    expect(await after.boundingBox()).toEqual(await before.boundingBox());
    if (width === 1024 || width === 390) {
      const path = testInfo.outputPath(`wipe-${width}.png`);
      await page.screenshot({ path });
      await testInfo.attach(`wipe-${width}`, { path, contentType: "image/png" });
    }
  }
  await page.getByLabel("ビューポートサイズ").selectOption("mobile-lg");
  await expect(before).toHaveCSS("width", "390px");
  await page.getByTitle("縦横を回転").click();
  for (const frame of [before, after]) {
    await expect(frame).toHaveCSS("width", "844px");
    await expect(frame).toHaveCSS("height", "390px");
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await mode.selectOption("side-by-side");
  await expect(after).toBeVisible();
  await expect(before).toBeHidden();
});

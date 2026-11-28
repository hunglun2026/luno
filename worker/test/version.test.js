// 版本號只有一份來源（kedu/VERSION），歡迎頁與說明書頁尾顯示的要跟它一致，且更新紀錄要有同一版
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const version = read("VERSION").trim();

describe("版本號一致", () => {
  it("VERSION 是 x.y.z", () => { expect(version).toMatch(/^\d+\.\d+\.\d+$/); });
  it("歡迎頁頁尾顯示同一版", () => { expect(read("public/index.html")).toContain("v" + version); });
  it("說明書頁尾顯示同一版", () => { expect(read("public/manual.html")).toContain("v" + version); });
  it("CHANGELOG 有這一版", () => { expect(read("CHANGELOG.md")).toContain("## " + version); });
});

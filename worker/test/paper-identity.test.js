// 原卷作答的身分檢查（2026-11-28 對抗審查）：X-Client-Id 是請求方自填，
// 不能填成帳號學生的代號（u5）去讀別人的作答；真的裝置 ID 讀自己的仍要通過。
import { describe, it, expect } from "vitest";
import worker from "../src/index.js";
import { makeEnv, req } from "./helpers.js";

function envWithSubmission(studentId) {
  const env = makeEnv();
  const now = Date.now();
  env.DB._db.exec(
    "INSERT INTO papers (id, title, owner_client_id, created_at, expires_at) VALUES ('pap123456789','卷','owner-dev'," + now + "," + (now + 86400000) + ")"
  );
  env.DB._db.exec(
    "INSERT INTO paper_submissions (paper_id, student_id, name, answers_json, updated_at, submitted_at) VALUES ('pap123456789','" + studentId + "','小明','{}'," + now + "," + now + ")"
  );
  return env;
}
const get = (env, sid, headers) => worker.fetch(req("/api/paper/pap123456789/submission/" + sid, { headers }), env, {});

describe("原卷單筆作答讀取的身分", () => {
  it("冒充帳號學生代號 u5 不能讀別人的作答", async () => {
    const env = envWithSubmission("u5");
    const r = await get(env, "u5", { "X-Client-Id": "u5" });
    expect(r.status).toBe(403);
  });
  it("真的裝置 ID 讀自己的作答仍然可以", async () => {
    const dev = "3f2b9c1e-aaaa-4bbb-8ccc-1234567890ab";
    const env = envWithSubmission(dev);
    const r = await get(env, dev, { "X-Client-Id": dev });
    expect(r.status).toBe(200);
    expect((await r.json()).name).toBe("小明");
  });
  it("別台裝置讀不到", async () => {
    const env = envWithSubmission("3f2b9c1e-aaaa-4bbb-8ccc-1234567890ab");
    const r = await get(env, "3f2b9c1e-aaaa-4bbb-8ccc-1234567890ab", { "X-Client-Id": "other-device" });
    expect(r.status).toBe(403);
  });
});

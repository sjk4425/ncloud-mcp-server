import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NcloudClient } from "../client/ncloud-client.js";
import { registerSubAccountTools } from "./governance-sub-account.js";

/**
 * Sub Account v1 역할 도구(민간·금융존) — 공식 가이드 management-subaccount 역할 섹션(2026-11-24 판) 대조.
 * 경로·메서드·본문을 requestRaw mock 으로 확인한다.
 */
function setup(getRole: any = { roleType: "Server" }) {
  const client = new NcloudClient({ accessKey: "a", secretKey: "s", baseUrl: "https://subaccount.apigw.ntruss.com", regionCode: "KR" });
  const spy = vi.spyOn(client, "requestRaw").mockImplementation(async (method: string) => (method === "GET" ? getRole : { success: true }));
  const server = new McpServer({ name: "t", version: "1" });
  registerSubAccountTools(server, client);
  const reg = (server as any)._registeredTools;
  const entry = (n: string) => (reg instanceof Map ? reg.get(n) : reg[n]);
  const call = (n: string, a: any) => entry(n).handler(entry(n).inputSchema.parse(a), {} as any);
  return { spy, call, entry };
}
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");

describe("Role 조회·수정·상태", () => {
  it("get_role_detail: GET /api/v1/roles/{roleNo} (인코딩)", async () => {
    const { spy, call } = setup();
    await call("ncloud_get_role_detail", { roleNo: "r/1" });
    expect(spy).toHaveBeenCalledWith("GET", "/api/v1/roles/r%2F1");
  });

  it("update_role: 현재 역할을 읽어 roleType·roleName 을 채운다(라이브: roleName 없으면 400)", async () => {
    const { spy, call } = setup({ roleType: "Server", roleName: "cur-name", descCont: "old" });
    await call("ncloud_update_role", { roleNo: "r1", descCont: "d" });
    expect(spy).toHaveBeenNthCalledWith(1, "GET", "/api/v1/roles/r1");
    expect(spy).toHaveBeenLastCalledWith("PUT", "/api/v1/roles/r1", undefined, { roleType: "Server", roleName: "cur-name", descCont: "d" });
  });

  it("update_role: 이름만 바꾸면 설명은 유지, Account 역할은 sessionExpirationSec 유지", async () => {
    const { spy, call } = setup({ roleType: "Account", roleName: "cur", descCont: "keep", sessionExpirationSec: 3600 });
    await call("ncloud_update_role", { roleNo: "r1", roleName: "new-name" });
    expect(spy).toHaveBeenLastCalledWith("PUT", "/api/v1/roles/r1", undefined, { roleType: "Account", roleName: "new-name", descCont: "keep", sessionExpirationSec: 3600 });
  });

  it("update_role: Server 역할에 sessionExpirationSec → 호출 전 거부, 이름 규칙 위반 → 스키마 오류", async () => {
    const { spy, call, entry } = setup({ roleType: "Server" });
    const r = await call("ncloud_update_role", { roleNo: "r1", sessionExpirationSec: 600 });
    expect(r.isError).toBe(true);
    expect(spy.mock.calls.filter((c) => c[0] === "PUT")).toHaveLength(0);
    expect(entry("ncloud_update_role").inputSchema.safeParse({ roleNo: "r1", roleName: "1ab" }).success).toBe(false);
    expect(entry("ncloud_update_role").inputSchema.safeParse({ roleNo: "r1", roleName: "역할-이름_1" }).success).toBe(true);
  });

  it("set_role_status: PUT /roles/{roleNo}/enable?active=false", async () => {
    const { spy, call } = setup();
    await call("ncloud_set_role_status", { roleNo: "r1", active: false });
    expect(spy).toHaveBeenCalledWith("PUT", "/api/v1/roles/r1/enable", { active: false });
  });

  it("set_roles_status: PUT /roles?active=true, 본문은 roleNo 배열 그대로", async () => {
    const { spy, call } = setup();
    await call("ncloud_set_roles_status", { roleNoList: ["r1", "r2"], active: true });
    expect(spy).toHaveBeenCalledWith("PUT", "/api/v1/roles", { active: true }, ["r1", "r2"]);
  });
});

describe("Role 정책 할당·해제", () => {
  it("attach_policy_to_role: POST /roles/{roleNo}/policies {policyIdList}", async () => {
    const { spy, call } = setup();
    await call("ncloud_attach_policy_to_role", { roleNo: "r1", policyIdList: ["p1", "p2"] });
    expect(spy).toHaveBeenCalledWith("POST", "/api/v1/roles/r1/policies", undefined, { policyIdList: ["p1", "p2"] });
  });

  it("detach_policy_from_role: confirm 게이트 후 DELETE + body", async () => {
    const { spy, call } = setup();
    const r = await call("ncloud_detach_policy_from_role", { roleNo: "r1", policyIdList: ["p1"] });
    expect(text(r)).toContain("confirm=true");
    expect(spy).not.toHaveBeenCalled();
    await call("ncloud_detach_policy_from_role", { roleNo: "r1", policyIdList: ["p1"], confirm: true });
    expect(spy).toHaveBeenCalledWith("DELETE", "/api/v1/roles/r1/policies", undefined, { policyIdList: ["p1"] });
  });

  it("빈 policyIdList 는 스키마 오류", () => {
    const { entry } = setup();
    expect(entry("ncloud_attach_policy_to_role").inputSchema.safeParse({ roleNo: "r1", policyIdList: [] }).success).toBe(false);
  });
});

describe("Account 역할 적용 대상", () => {
  it("get_role_target_account: GET /roles/{roleNo}/entities/account", async () => {
    const { spy, call } = setup();
    await call("ncloud_get_role_target_account", { roleNo: "r1" });
    expect(spy).toHaveBeenCalledWith("GET", "/api/v1/roles/r1/entities/account");
  });

  it("get_role_target_account: {success:true} 만 오면 '대상 없음' 안내, 대상이 있으면 그대로", async () => {
    const empty = setup({ success: true });
    const r1 = text(await empty.call("ncloud_get_role_target_account", { roleNo: "r1" }));
    expect(r1).toContain("No target account");
    const set = setup({ isMyAccount: true, accountName: "acme", loginId: "o***" });
    const r2 = text(await set.call("ncloud_get_role_target_account", { roleNo: "r1" }));
    expect(r2).not.toContain("No target account");
    expect(r2).toContain("acme");
  });

  it("attach_role_account: isMyAccount=true 면 다른 필드를 보내지 않는다", async () => {
    const { spy, call } = setup();
    await call("ncloud_attach_role_account", { roleNo: "r1", isMyAccount: true, accountName: "x", loginId: "y" });
    expect(spy).toHaveBeenCalledWith("POST", "/api/v1/roles/r1/entities/account", undefined, { isMyAccount: true });
  });

  it("attach_role_account: isMyAccount=false 인데 loginId 없으면 거부, 있으면 전송", async () => {
    const { spy, call } = setup();
    const r = await call("ncloud_attach_role_account", { roleNo: "r1", isMyAccount: false, accountName: "acme" });
    expect(r.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    await call("ncloud_attach_role_account", { roleNo: "r1", isMyAccount: false, accountName: "acme", loginId: "owner@example.com" });
    expect(spy).toHaveBeenCalledWith("POST", "/api/v1/roles/r1/entities/account", undefined, { isMyAccount: false, accountName: "acme", loginId: "owner@example.com" });
  });

  it("detach_role_account: confirm 후 DELETE", async () => {
    const { spy, call } = setup();
    await call("ncloud_detach_role_account", { roleNo: "r1", confirm: true });
    expect(spy).toHaveBeenCalledWith("DELETE", "/api/v1/roles/r1/entities/account");
  });
});

describe("Role 태그", () => {
  it("list/add/remove: /api/v1/roles/{roleNo}/tags (가이드 예시 경로)", async () => {
    const { spy, call } = setup();
    await call("ncloud_list_role_tags", { roleNo: "r1" });
    expect(spy).toHaveBeenLastCalledWith("GET", "/api/v1/roles/r1/tags");
    await call("ncloud_add_role_tag", { roleNo: "r1", tagKey: "env", tagValue: "dev" });
    expect(spy).toHaveBeenLastCalledWith("POST", "/api/v1/roles/r1/tags", undefined, { tagKey: "env", tagValue: "dev" });
    await call("ncloud_remove_role_tag", { roleNo: "r1", tagKey: "env", tagValue: "dev", confirm: true });
    expect(spy).toHaveBeenLastCalledWith("DELETE", "/api/v1/roles/r1/tags", undefined, { tagKey: "env", tagValue: "dev" });
  });
});

describe("전환 가능 역할", () => {
  it("list: 검색 조건을 쿼리로", async () => {
    const { spy, call } = setup();
    await call("ncloud_list_switchable_roles", { searchColumn: "roleDisplayName", searchWord: "ops" });
    expect(spy).toHaveBeenCalledWith("GET", "/api/v1/switchable-roles", { searchColumn: "roleDisplayName", searchWord: "ops" });
  });

  it("register·update 모두 displayName 3~30자로 통일", async () => {
    const { spy, call, entry } = setup();
    for (const n of ["ncloud_register_switchable_role", "ncloud_update_switchable_role"]) {
      expect(entry(n).inputSchema.safeParse({ roleNrn: "n", displayName: "ab" }).success, n).toBe(false);
      expect(entry(n).inputSchema.safeParse({ roleNrn: "n", displayName: "abc" }).success, n).toBe(true);
    }
    await call("ncloud_register_switchable_role", { roleNrn: "nrn:x", displayName: "ops", description: "d" });
    expect(spy).toHaveBeenLastCalledWith("POST", "/api/v1/switchable-roles", undefined, { roleNrn: "nrn:x", displayName: "ops", description: "d" });
  });

  it("delete: 본문은 NRN 배열 그대로, confirm 게이트", async () => {
    const { spy, call } = setup();
    const r = await call("ncloud_delete_switchable_roles", { roleNrns: ["nrn:a"] });
    expect(text(r)).toContain("confirm=true");
    await call("ncloud_delete_switchable_roles", { roleNrns: ["nrn:a"], confirm: true });
    expect(spy).toHaveBeenCalledWith("DELETE", "/api/v1/switchable-roles", undefined, ["nrn:a"]);
  });
});

describe("파괴적 도구 표기", () => {
  it("detach/remove/delete 도구는 ⚠️ Destructive", () => {
    const { entry } = setup();
    for (const n of ["ncloud_detach_policy_from_role", "ncloud_detach_role_account", "ncloud_remove_role_tag", "ncloud_delete_switchable_roles"]) {
      expect(entry(n).description, n).toContain("⚠️ Destructive");
    }
  });
});

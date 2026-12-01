import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NcloudClient } from "../client/ncloud-client.js";
import { registerSubAccountV2Tools } from "./governance-sub-account-v2.js";

/**
 * 공공존 Sub Account v2 역할 추가 도구 11개(2026-12-01) — 가이드 gov-iam-v2-role-*(2026-10-22 판) 경로·본문 대조.
 */
const R1 = "8e066e50-9c3a-11e7-8a66-1e5021fa7c84";
const R2 = "9e066e50-9c3a-11e7-8a66-1e5021fa7c85";

function harness(getResult: any = { success: true }) {
  const server = new McpServer({ name: "t", version: "1.0.0" });
  const client = new NcloudClient({ accessKey: "k", secretKey: "s", baseUrl: "https://subaccount.apigw.gov-ntruss.com", regionCode: "KR" });
  registerSubAccountV2Tools(server, client);
  const tools = (server as any)._registeredTools;
  const entry = (n: string) => (tools instanceof Map ? tools.get(n) : tools[n]);
  const spy = vi.spyOn(client, "requestRaw").mockImplementation(async (m: string) => (m === "GET" ? getResult : undefined));
  return { spy, entry, call: (n: string, a: any) => entry(n).handler(entry(n).inputSchema.parse(a), {} as any) };
}
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");

describe("v2 역할 상태·대상", () => {
  it("set_roles_status: POST /roles/change-status {roleIds, active} (중복 제거)", async () => {
    const h = harness();
    await h.call("ncloud_set_roles_status", { roleIds: [R1, R2, R1], active: false });
    expect(h.spy).toHaveBeenCalledWith("POST", "/api/v2/roles/change-status", undefined, { roleIds: [R1, R2], active: false });
  });

  it("set_roles_status: 101개 이상은 거부", async () => {
    const h = harness();
    const ids = Array.from({ length: 101 }, (_, i) => `id-${i}`);
    const r = await h.call("ncloud_set_roles_status", { roleIds: ids, active: true });
    expect(r.isError).toBe(true);
    expect(h.spy).not.toHaveBeenCalled();
  });

  it("get_role_target_account: GET /roles/{roleId}/account", async () => {
    const h = harness();
    await h.call("ncloud_get_role_target_account", { roleId: R1 });
    expect(h.spy).toHaveBeenCalledWith("GET", `/api/v2/roles/${R1}/account`);
  });
});

describe("v2 역할 태그", () => {
  it("list: 페이지·정렬 쿼리, add/remove: POST add-tags / remove-tags", async () => {
    const h = harness();
    await h.call("ncloud_list_role_tags", { roleId: R1, pageNo: 1, pageSize: 50, sort: ["tagValue,desc"] });
    expect(h.spy.mock.calls[0][0]).toBe("GET");
    expect(h.spy.mock.calls[0][1]).toBe(`/api/v2/roles/${R1}/tags?pageNo=1&pageSize=50&sort=tagValue%2Cdesc`);
    await h.call("ncloud_add_role_tag", { roleId: R1, tagKey: "env", tagValue: "dev" });
    expect(h.spy).toHaveBeenLastCalledWith("POST", `/api/v2/roles/${R1}/add-tags`, undefined, { tagKey: "env", tagValue: "dev" });
    const gate = await h.call("ncloud_remove_role_tag", { roleId: R1, tagKey: "env", tagValue: "dev" });
    expect(text(gate)).toContain("confirm=true");
    await h.call("ncloud_remove_role_tag", { roleId: R1, tagKey: "env", tagValue: "dev", confirm: true });
    expect(h.spy).toHaveBeenLastCalledWith("POST", `/api/v2/roles/${R1}/remove-tags`, undefined, { tagKey: "env", tagValue: "dev" });
  });
});

describe("v2 전환 가능 역할", () => {
  it("list / get", async () => {
    const h = harness();
    await h.call("ncloud_list_switchable_roles", {});
    expect(h.spy).toHaveBeenLastCalledWith("GET", "/api/v2/switchable-roles");
    await h.call("ncloud_get_switchable_role", { roleId: R1 });
    expect(h.spy).toHaveBeenLastCalledWith("GET", `/api/v2/switchable-roles/${R1}`);
  });

  it("register: NRN·표시 이름 규칙 검증 후 POST", async () => {
    const h = harness();
    const nrn = `nrn:GOV:IAM::12345678:Role/${R1}`;
    expect(h.entry("ncloud_register_switchable_role").inputSchema.safeParse({ roleNrn: "not-an-nrn", displayName: "ops" }).success).toBe(false);
    expect(h.entry("ncloud_register_switchable_role").inputSchema.safeParse({ roleNrn: nrn, displayName: "1ops" }).success).toBe(false);
    expect(h.entry("ncloud_register_switchable_role").inputSchema.safeParse({ roleNrn: nrn, displayName: "운영-역할_1" }).success).toBe(true);
    await h.call("ncloud_register_switchable_role", { roleNrn: nrn, displayName: "ops" });
    expect(h.spy).toHaveBeenLastCalledWith("POST", "/api/v2/switchable-roles", undefined, { roleNrn: nrn, displayName: "ops" });
  });

  it("update: 설명을 생략하면 현재 설명을 유지해 보낸다(PUT 은 전체 교체)", async () => {
    const h = harness({ roleId: R1, displayName: "old", description: "keep me" });
    await h.call("ncloud_update_switchable_role", { roleId: R1, displayName: "new-name" });
    expect(h.spy).toHaveBeenNthCalledWith(1, "GET", `/api/v2/switchable-roles/${R1}`);
    expect(h.spy).toHaveBeenLastCalledWith("PUT", `/api/v2/switchable-roles/${R1}`, undefined, { displayName: "new-name", description: "keep me" });
  });

  it("update: 설명을 주면 조회 없이 그대로", async () => {
    const h = harness();
    await h.call("ncloud_update_switchable_role", { roleId: R1, displayName: "new-name", description: "" });
    expect(h.spy).toHaveBeenCalledTimes(1);
    expect(h.spy).toHaveBeenLastCalledWith("PUT", `/api/v2/switchable-roles/${R1}`, undefined, { displayName: "new-name", description: "" });
  });

  it("delete 단건: DELETE, 일괄: POST batch-delete — 둘 다 confirm 게이트", async () => {
    const h = harness();
    const g1 = await h.call("ncloud_delete_switchable_role", { roleId: R1 });
    expect(text(g1)).toContain("confirm=true");
    await h.call("ncloud_delete_switchable_role", { roleId: R1, confirm: true });
    expect(h.spy).toHaveBeenLastCalledWith("DELETE", `/api/v2/switchable-roles/${R1}`);
    const g2 = await h.call("ncloud_delete_switchable_roles", { roleIds: [R1, R2] });
    expect(text(g2)).toContain("confirm=true");
    await h.call("ncloud_delete_switchable_roles", { roleIds: [R1, R2], confirm: true });
    expect(h.spy).toHaveBeenLastCalledWith("POST", "/api/v2/switchable-roles/batch-delete", undefined, { roleIds: [R1, R2] });
  });

  it("파괴적 도구는 ⚠️ Destructive", () => {
    const h = harness();
    for (const n of ["ncloud_remove_role_tag", "ncloud_delete_switchable_role", "ncloud_delete_switchable_roles"]) {
      expect(h.entry(n).description, n).toContain("⚠️ Destructive");
    }
  });
});

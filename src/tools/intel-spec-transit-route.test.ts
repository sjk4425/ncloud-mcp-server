import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NcloudClient } from "../client/ncloud-client.js";
import type { Zone } from "../client/endpoints.js";
import { filterSpecsByVendor, intelSpecWarning } from "./_intel-spec.js";
import { registerComputeServerTools } from "./compute-server.js";
import { registerContainersNksTools } from "./containers-nks.js";
import { registerAutoScalingTools } from "./compute-autoscaling.js";
import { registerRouteTableTools } from "./network-route-table.js";

/**
 * 2026-12 업데이트 요청 반영:
 *  - KR-1/KR-2 KVM Intel 스펙 판매 종료(2026-12-28, 공지 2345/2350) → AMD(-g3a) 안내·경고·필터 (생성은 막지 않음)
 *  - Route Table 경로 대상 TRANSITVPCCONNECT (2026-12-09 민간존 실호출 성공)
 */
function harness(register: (s: McpServer, c: NcloudClient) => void, regionCode = "KR") {
  const server = new McpServer({ name: "t", version: "1" });
  const client = new NcloudClient({ accessKey: "a", secretKey: "s", regionCode });
  register(server, client);
  const reg = (server as any)._registeredTools;
  const entry = (n: string) => (reg instanceof Map ? reg.get(n) : reg[n]);
  const call = (n: string, a: any) => entry(n).handler(entry(n).inputSchema.parse(a), {} as any);
  return { client, entry, call };
}
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");
const schemaText = (e: any) => JSON.stringify(z.toJSONSchema(e.inputSchema));

describe("intelSpecWarning", () => {
  it("민간존 KR 의 Intel KVM 스펙만 경고하고 AMD 대응을 제시", () => {
    expect(intelSpecWarning("s2-g3", "pub", "KR", "x")).toContain("s2-g3a");
    expect(intelSpecWarning("c16-g3", "pub", "KR", "x")).toContain("c16-g3a");
  });
  it("AMD·GPU·XEN·다른 리전·다른 존은 경고 없음", () => {
    for (const spec of ["s2-g3a", "gp1l4-g3", "gp8h120n4s30720-g3", "SVR.VSVR.STAND.C002.M008.NET.SSD.B050.G002", "m2-g2-h100"]) {
      expect(intelSpecWarning(spec, "pub", "KR", "x"), spec).toBeUndefined();
    }
    expect(intelSpecWarning("s2-g3", "pub", "JPN", "x")).toBeUndefined();
    for (const z of ["gov", "fin"] as Zone[]) expect(intelSpecWarning("s2-g3", z, "KR", "x")).toBeUndefined();
    expect(intelSpecWarning(undefined, "pub", "KR", "x")).toBeUndefined();
  });
});

describe("filterSpecsByVendor", () => {
  const vserver = {
    totalRows: 3,
    serverSpecList: [
      { serverSpecCode: "s2-g3a", serverProductCode: "SVR.VSVR.AMD.STAND.C002.M008.G003" },
      { serverSpecCode: "s2-g3", serverProductCode: "SVR.VSVR.STAND.C002.M008.G003" },
      { serverSpecCode: "gp1l4-g3", serverProductCode: "SVR.VSVR.GPU.L4.G001.C004.M048.G003" },
    ],
  };
  it("서버 스펙 응답(serverSpecList): AMD / INTEL 로 나누고 totalRows 갱신", () => {
    const amd = filterSpecsByVendor(vserver, "AMD", "serverSpecList") as any;
    expect(amd.serverSpecList.map((s: any) => s.serverSpecCode)).toEqual(["s2-g3a"]);
    expect(amd.totalRows).toBe(1);
    const intel = filterSpecsByVendor(vserver, "INTEL", "serverSpecList") as any;
    expect(intel.serverSpecList.map((s: any) => s.serverSpecCode)).toEqual(["s2-g3", "gp1l4-g3"]);
    expect(filterSpecsByVendor(vserver, undefined)).toBe(vserver);
  });
  it("NKS 스펙 응답(배열, detail.productCode)", () => {
    const nks = [
      { label: "s2-g3a", value: "s2-g3a", detail: { productCode: "SVR.VSVR.AMD.STAND.C002.M008.G003", serverSpecCode: "s2-g3a" } },
      { label: "s2-g3", value: "s2-g3", detail: { productCode: "SVR.VSVR.STAND.C002.M008.G003", serverSpecCode: "s2-g3" } },
    ];
    expect((filterSpecsByVendor(nks, "AMD") as any[]).map((x) => x.value)).toEqual(["s2-g3a"]);
    expect((filterSpecsByVendor(nks, "INTEL") as any[]).map((x) => x.value)).toEqual(["s2-g3"]);
  });
});

describe("서버 생성·스펙 조회", () => {
  const reg = (zone: Zone) => (s: McpServer, c: NcloudClient) => registerComputeServerTools(s, c, { zone });

  it("민간존 설명은 AMD 예시·판매 종료 안내, 공공존은 기존 예시", () => {
    const pub = harness(reg("pub"));
    expect(pub.entry("ncloud_create_server").description).toContain("-g3a");
    expect(pub.entry("ncloud_create_server").description).toContain("2026-12-28");
    expect(schemaText(pub.entry("ncloud_create_server"))).toContain("s2-g3a");
    const gov = harness(reg("gov"));
    expect(gov.entry("ncloud_create_server").description).not.toContain("2026-12-28");
  });

  it("get_server_specs: cpuVendor 는 API 로 보내지 않고 응답을 거른다", async () => {
    const h = harness(reg("pub"));
    const spy = vi.spyOn(h.client, "request").mockResolvedValue({
      totalRows: 2,
      serverSpecList: [
        { serverSpecCode: "c2-g3a", serverProductCode: "SVR.VSVR.AMD.HICPU.C002.M004.G003" },
        { serverSpecCode: "c2-g3", serverProductCode: "SVR.VSVR.HICPU.C002.M004.G003" },
      ],
    });
    const r = await h.call("ncloud_get_server_specs", { zoneCode: "KR-2", cpuVendor: "AMD" });
    expect(spy).toHaveBeenCalledWith("/vserver/v2/getServerSpecList", { zoneCode: "KR-2" });
    expect(text(r)).toContain("c2-g3a");
    expect(text(r)).not.toContain("\"c2-g3\"");
  });

  it("create_server dryRun: Intel 스펙이면 경고, 값은 그대로 전송 예정", async () => {
    const h = harness(reg("pub"));
    const spy = vi.spyOn(h.client, "request");
    const r = text(await h.call("ncloud_create_server", { serverImageNo: "1", serverSpecCode: "s2-g3", vpcNo: "1", subnetNo: "2", dryRun: true }));
    expect(spy).not.toHaveBeenCalled();
    expect(r).toContain("s2-g3a");
    expect(r).toMatch(/"serverSpecCode":\s*"s2-g3"/);
    const amd = text(await h.call("ncloud_create_server", { serverImageNo: "1", serverSpecCode: "s2-g3a", vpcNo: "1", subnetNo: "2", dryRun: true }));
    expect(amd).not.toContain("intelSpecWarning");
  });

  it("create_server 실호출: 생성은 막지 않고 결과에 경고", async () => {
    const h = harness(reg("pub"));
    vi.spyOn(h.client, "request").mockResolvedValue({ serverInstanceList: [{ serverInstanceNo: "9", serverName: "a" }] });
    const r = text(await h.call("ncloud_create_server", { serverImageNo: "1", serverSpecCode: "m4-g3", vpcNo: "1", subnetNo: "2" }));
    expect(r).toContain("m4-g3a");
  });
});

describe("NKS", () => {
  const reg = (zone: Zone) => (s: McpServer, c: NcloudClient) => registerContainersNksTools(s, c, { zone });
  const cluster = {
    name: "c1", clusterType: "SVR.VNKS.STAND.C004.M016.G003", loginKeyName: "k", regionCode: "KR", vpcNo: 1, subnetNoList: [2],
    lbPublicSubnetNo: 3, lbPrivateSubnetNo: 4, hypervisorCode: "KVM", zoneCode: "KR-2", k8sVersion: "1.35.3-nks.2",
    nodePool: [{ name: "np", nodeCount: 1, softwareCode: "SW.X.G003|1", serverSpecCode: "c2-g3", storageSize: 100 }],
  };

  it("create_cluster: 설명은 AMD 예시, dryRun·결과에 Intel 경고", async () => {
    const h = harness(reg("pub"));
    expect(h.entry("ncloud_nks_create_cluster").description).toContain("s2-g3a");
    const dry = text(await h.call("ncloud_nks_create_cluster", { ...cluster, dryRun: true }));
    expect(dry).toContain("c2-g3a");
    vi.spyOn(h.client, "requestRaw").mockResolvedValue({ uuid: "u1" });
    const r = text(await h.call("ncloud_nks_create_cluster", cluster));
    expect(r).toContain("u1");
    expect(r).toContain("c2-g3a");
  });

  it("create_node_pool: Intel 스펙 경고, AMD 는 경고 없음", async () => {
    const h = harness(reg("pub"));
    const spy = vi.spyOn(h.client, "requestRaw").mockResolvedValue(undefined);
    const r = text(await h.call("ncloud_nks_create_node_pool", { clusterUuid: "u", name: "np", nodeCount: 1, serverSpecCode: "s4-g3", storageSize: 100 }));
    expect(r).toContain("s4-g3a");
    expect(spy.mock.calls[0][3]).toMatchObject({ serverSpecCode: "s4-g3" });
    const ok = text(await h.call("ncloud_nks_create_node_pool", { clusterUuid: "u", name: "np", nodeCount: 1, serverSpecCode: "s4-g3a", storageSize: 100 }));
    expect(ok).not.toContain("⚠️");
  });

  it("nks_get_server_specs: cpuVendor 필터는 쿼리로 보내지 않는다", async () => {
    const h = harness(reg("pub"));
    const spy = vi.spyOn(h.client, "requestRaw").mockResolvedValue([
      { value: "s2-g3a", detail: { productCode: "SVR.VSVR.AMD.STAND.C002.M008.G003" } },
      { value: "s2-g3", detail: { productCode: "SVR.VSVR.STAND.C002.M008.G003" } },
    ]);
    const r = text(await h.call("ncloud_nks_get_server_specs", { softwareCode: "SW|1", zoneCode: "KR-2", cpuVendor: "AMD" }));
    expect(spy.mock.calls[0][2]).toEqual({ softwareCode: "SW|1", zoneCode: "KR-2" });
    expect(r).toContain("s2-g3a");
    expect(r).not.toContain("\"s2-g3\"");
  });
});

describe("Auto Scaling launch config", () => {
  it("Intel 스펙이면 dryRun 경고", async () => {
    const h = harness((s, c) => registerAutoScalingTools(s, c, { zone: "pub" }));
    const r = text(await h.call("ncloud_create_launch_config", { serverImageNo: "1", serverSpecCode: "c4-g3", dryRun: true }));
    expect(r).toContain("c4-g3a");
  });
});

describe("Route Table TRANSITVPCCONNECT", () => {
  it("Transit VPC 존: 설명에 TRANSITVPCCONNECT, 요청은 routeList.1.* 로 평탄화", async () => {
    const h = harness((s, c) => registerRouteTableTools(s, c, { transitVpc: true }));
    expect(schemaText(h.entry("ncloud_add_route"))).toContain("TRANSITVPCCONNECT");
    expect(schemaText(h.entry("ncloud_remove_route"))).toContain("TRANSITVPCCONNECT");
    expect(schemaText(h.entry("ncloud_add_route"))).toContain("ncloud_list_transit_vpc_connects");
    const spy = vi.spyOn(h.client, "request").mockResolvedValue({});
    const route = { routeTableNo: "1", vpcNo: "2", destinationCidrBlock: "10.99.0.0/16", targetTypeCode: "TRANSITVPCCONNECT", targetNo: "3", targetName: "tvc" };
    await h.call("ncloud_add_route", route);
    expect(spy).toHaveBeenLastCalledWith("/vpc/v2/addRoute", expect.objectContaining({
      "routeList.1.targetTypeCode": "TRANSITVPCCONNECT", "routeList.1.targetNo": "3", "routeList.1.targetName": "tvc",
    }));
    await h.call("ncloud_remove_route", { ...route, confirm: true });
    expect(spy).toHaveBeenLastCalledWith("/vpc/v2/removeRoute", expect.objectContaining({ "routeList.1.targetTypeCode": "TRANSITVPCCONNECT" }));
  });

  it("공공존(Transit VPC 없음)은 기존 설명", () => {
    const h = harness((s, c) => registerRouteTableTools(s, c));
    expect(schemaText(h.entry("ncloud_add_route"))).not.toContain("TRANSITVPCCONNECT");
  });
});

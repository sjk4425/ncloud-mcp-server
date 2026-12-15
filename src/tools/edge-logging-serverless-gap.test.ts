import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NcloudClient, _looksRetryable } from "../client/ncloud-client.js";
import { registerGlobalEdgeTools } from "./cdn-global-edge.js";
import { registerDatabaseServerlessTools } from "./database-serverless.js";

/**
 * 2026-12-15 보고 반영:
 *  - Global Edge: 로그 bucketPrefix 검증('-'·'_' → API 400 0040), 문자열 code 보존, 재배포 중 403 0032 재시도 판정, 로그 전용 도구
 *  - 공통 재시도 판정 표(상품별 실측 코드·문구)
 *  - Cloud DB Serverless: AUDIT 로그 타입, 로테이션 키(BIN 불가), uploadPath 규칙, Operation results 설명
 */
function harness(register: (s: McpServer, c: NcloudClient) => void, baseUrl = "https://edge.apigw.ntruss.com") {
  const server = new McpServer({ name: "t", version: "1" });
  const client = new NcloudClient({ accessKey: "a", secretKey: "s", baseUrl, regionCode: "KR" });
  register(server, client);
  const reg = (server as any)._registeredTools;
  const entry = (n: string) => (reg instanceof Map ? reg.get(n) : reg[n]);
  const call = (n: string, a: any) => entry(n).handler(entry(n).inputSchema.parse(a), {} as any);
  return { client, entry, call };
}
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");

function jsonResponse(body: any, status: number) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null, forEach: () => {} },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("재시도 판정 표 (상품 공통)", () => {
  const cases: [string, number, string, string, boolean, string?][] = [
    ["Network ACL", 400, "1009022", "Network ACL is not in operational state.", true],
    ["Server", 400, "1100031", "The server cannot be controlled by the NCLOUD API.", true],
    ["Route Table", 400, "1018005", "You must delete all Route information …", true],
    ["Global Edge", 403, "0032", "현재 Edge 상태는 변경할 수 없습니다.", true, "Global Edge"],
    ["Server snapshot", 400, "3001008", "The storage allocated to the server is being manipulated.", true],
    ["Auto Scaling", 400, "1250700", "The scaling action is in progress.", true],
    ["Init Script", 400, "1101062", "The server using it is doing something else.", true],
    ["Serverless", 409, "ResourceInUse", "The cluster is in use.", true],
    ["Billing", 500, "2300", "You cannot call the discount API.", false],
  ];
  for (const [name, status, code, message, expected, product] of cases) {
    it(`${name} ${code}/${status} → ${expected ? "예" : "아니오"}`, () => {
      expect(_looksRetryable(status, message, code, false, product)).toBe(expected);
    });
  }
  it("Global Edge 0032 는 다른 상품에서는 재시도 코드가 아니다", () => {
    expect(_looksRetryable(403, "Forbidden", "0032")).toBe(false);
  });
  it("이름 중복(already in use)·필드 오류(0040)는 재시도 불가", () => {
    expect(_looksRetryable(400, "The name is already in use.", "1234")).toBe(false);
    expect(_looksRetryable(400, "Field validation Error", "0040", false, "Global Edge")).toBe(false);
  });
});

describe("Global Edge 에러 본문 — 문자열 code 보존", () => {
  beforeEach(() => { delete process.env.NCLOUD_LANG; });

  it("400 0040: 에러 코드 0040, HTTP 상태 400, 본문 traceId", async () => {
    const client = new NcloudClient({ accessKey: "a", secretKey: "s", baseUrl: "https://edge.apigw.ntruss.com" });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ traceId: "t-0040", path: "/v1/external/cdn-edges/1", product: "Global Edge", status: 400, code: "0040", message: "Field validation Error" }, 400)));
    const msg = String(await client.putRequest("/api/v1/cdn-edges/1", {}).catch((e: Error) => e));
    expect(msg).toContain("에러 코드: 0040");
    expect(msg).toContain("HTTP 상태: 400");
    expect(msg).toContain("t-0040");
    expect(msg).toMatch(/재시도 가능: 아니오/);
  });

  it("403 0032(재배포 중): 재시도 가능", async () => {
    const client = new NcloudClient({ accessKey: "a", secretKey: "s", baseUrl: "https://edge.apigw.ntruss.com" });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ product: "Global Edge", status: 403, code: "0032", message: "현재 Edge 상태는 변경할 수 없습니다." }, 403)));
    const msg = String(await client.putRequest("/api/v1/cdn-edges/1", {}).catch((e: Error) => e));
    expect(msg).toContain("에러 코드: 0032");
    expect(msg).toMatch(/재시도 가능: 예/);
  });

  it("문자열 code 가 없는 REST 본문은 기존처럼 status 를 코드로 쓴다", async () => {
    const client = new NcloudClient({ accessKey: "a", secretKey: "s", baseUrl: "https://nks.apigw.ntruss.com" });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ status: 400, error: "Bad Request", message: "invalid addon" }, 400)));
    const msg = String(await client.requestRaw("POST", "/vnks/v2/x", undefined, {}).catch((e: Error) => e));
    expect(msg).toContain("에러 코드: 400");
  });
});

describe("Global Edge 로그 prefix 검증", () => {
  const reg = (s: McpServer, c: NcloudClient) => registerGlobalEdgeTools(s, c);

  it("create_edge: '-'·'_' 거부, 영문·숫자·'/' 허용", () => {
    const h = harness(reg);
    const schema = h.entry("ncloud_edge_create_edge").inputSchema;
    const base = { profileId: 1, edgeName: "e1", protocolType: "HTTPS", regionType: "KOREA", serviceDomainType: "NCP_DOMAIN_AUTO", originType: "CUSTOM", originCustomLocation: "a.example.com", edgeLoggingBucketName: "b" };
    expect(schema.safeParse({ ...base, edgeLoggingBucketPrefix: "ge-vod-log" }).success).toBe(false);
    expect(schema.safeParse({ ...base, edgeLoggingBucketPrefix: "ge_vod_log" }).success).toBe(false);
    expect(schema.safeParse({ ...base, edgeLoggingBucketPrefix: "log/sample" }).success).toBe(true);
    expect(schema.safeParse({ ...base, edgeLoggingBucketPrefix: "edgelog" }).success).toBe(true);
  });

  it("edit_edge: configuration 안의 잘못된 prefix 는 호출 전에 거부", async () => {
    const h = harness(reg);
    const spy = vi.spyOn(h.client, "putRequest");
    const cfg = { distributionConfig: { edgeLogging: { enabled: true, bucketPrefix: "ge-vod-log", objectStorage: { region: "KR", bucketName: "b" } } } };
    const r = await h.call("ncloud_edge_edit_edge", { edgeId: 1, configuration: JSON.stringify(cfg) });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("ge-vod-log");
    expect(spy).not.toHaveBeenCalled();
    expect(h.entry("ncloud_edge_edit_edge").description).toContain("0032");
  });
});

describe("ncloud_edge_set_logging", () => {
  const reg = (s: McpServer, c: NcloudClient) => registerGlobalEdgeTools(s, c);
  const edge = (logging: any) => ({
    code: "0000", message: "Success",
    result: {
      profileId: 1001, edgeName: "e1", productType: "VOD_STATION",
      distributionConfig: { protocolType: "HTTPS", regionType: "KOREA", serviceDomain: { domainType: "NCP_DOMAIN_AUTO", domainName: "x" }, edgeLogging: logging },
      originalCopyConfig: { o: 1 }, cachingConfig: { c: 1 }, managedRule: { m: 1 }, headerPolicies: [], optimizationConfig: { z: 1 }, accessControl: { a: 1 },
    },
  });
  const mockGet = (client: NcloudClient, logging: any, status = "RUNNING") =>
    vi.spyOn(client, "requestRaw").mockImplementation(async (_m: string, path: string) =>
      path.endsWith("/status") ? { code: "0000", message: "Success", result: status } : edge(logging));

  it("로그 켜기: edgeLogging 만 바꾸고 productType 은 빼서 PUT", async () => {
    const h = harness(reg);
    mockGet(h.client, { enabled: false });
    const put = vi.spyOn(h.client, "putRequest").mockResolvedValue({ code: "0000" });
    const r = text(await h.call("ncloud_edge_set_logging", { edgeId: 5, enabled: true, bucketName: "logs", bucketPrefix: "edgelog" }));
    expect(put).toHaveBeenCalledTimes(1);
    const [path, body] = put.mock.calls[0] as [string, any];
    expect(path).toBe("/api/v1/cdn-edges/5");
    expect(body.productType).toBeUndefined();
    expect(body.profileId).toBe(1001);
    expect(body.accessControl).toEqual({ a: 1 });
    expect(body.distributionConfig.serviceDomain).toEqual({ domainType: "NCP_DOMAIN_AUTO", domainName: "x" });
    expect(body.distributionConfig.edgeLogging).toEqual({ enabled: true, bucketPrefix: "edgelog", objectStorage: { region: "KR", bucketName: "logs" } });
    expect(r).toContain("PUBLISHING");
  });

  it("이미 같은 설정이면 PUT 하지 않는다(불필요한 재배포 방지)", async () => {
    const h = harness(reg);
    mockGet(h.client, { enabled: true, bucketPrefix: "monitoring", objectStorage: { region: "KR", bucketName: "ops" } });
    const put = vi.spyOn(h.client, "putRequest");
    const r = text(await h.call("ncloud_edge_set_logging", { edgeId: 5, enabled: true }));
    expect(put).not.toHaveBeenCalled();
    expect(r).toMatch(/"changed":\s*false/);
    const off = harness(reg);
    mockGet(off.client, { enabled: false });
    const put2 = vi.spyOn(off.client, "putRequest");
    await off.call("ncloud_edge_set_logging", { edgeId: 5, enabled: false });
    expect(put2).not.toHaveBeenCalled();
  });

  it("RUNNING 이 아니면 거부, 버킷 없이 켜기 거부, 잘못된 prefix 는 스키마 오류", async () => {
    const h = harness(reg);
    mockGet(h.client, { enabled: false }, "PUBLISHING");
    const put = vi.spyOn(h.client, "putRequest");
    const r = await h.call("ncloud_edge_set_logging", { edgeId: 5, enabled: true, bucketName: "logs" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("PUBLISHING");
    const nob = harness(reg);
    mockGet(nob.client, { enabled: false });
    expect((await nob.call("ncloud_edge_set_logging", { edgeId: 5, enabled: true })).isError).toBe(true);
    expect(h.entry("ncloud_edge_set_logging").inputSchema.safeParse({ edgeId: 5, enabled: true, bucketPrefix: "a-b" }).success).toBe(false);
    expect(put).not.toHaveBeenCalled();
  });

  it("dryRun: 상태 확인·PUT 없이 본문만", async () => {
    const h = harness(reg);
    const get = mockGet(h.client, { enabled: false });
    const put = vi.spyOn(h.client, "putRequest");
    const r = text(await h.call("ncloud_edge_set_logging", { edgeId: 5, enabled: true, bucketName: "logs", dryRun: true }));
    expect(put).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    expect(r).toContain("Dry-Run");
    expect(r).not.toContain("VOD_STATION");
  });
});

describe("Cloud DB Serverless 릴리스 노트 대응", () => {
  const reg = (s: McpServer, c: NcloudClient) => registerDatabaseServerlessTools(s, c);
  const BASE = "https://clouddb-serverless.apigw.ntruss.com";

  it("list_logs logType=AUDIT 통과·쿼리 전달", async () => {
    const h = harness(reg, BASE);
    const spy = vi.spyOn(h.client, "requestRaw").mockResolvedValue({ logs: [] });
    await h.call("ncloud_serverless_list_logs", { clusterName: "db-c1", instanceName: "db-c1-i1", logType: "AUDIT" });
    expect(String(spy.mock.calls[0][1])).toContain("logType=AUDIT");
  });

  it("update_log_config: BIN 키 거부, AUDIT 허용", () => {
    const h = harness(reg, BASE);
    const schema = h.entry("ncloud_serverless_update_log_config").inputSchema;
    expect(schema.safeParse({ clusterName: "db-c1", rotations: { BIN: { rotationType: "DAILY", fileCount: 7 } } }).success).toBe(false);
    expect(schema.safeParse({ clusterName: "db-c1", rotations: { AUDIT: { rotationType: "DAILY", fileCount: 7 } } }).success).toBe(true);
  });

  it("export_logs·export_backup uploadPath: 허용 문자만", () => {
    const h = harness(reg, BASE);
    const logs = h.entry("ncloud_serverless_export_logs").inputSchema;
    const okLogs = { clusterName: "db-c1", instanceName: "db-c1-i1", logs: [{ name: "audit.log", logType: "AUDIT" }], bucketName: "b" };
    expect(logs.safeParse({ ...okLogs, uploadPath: "logs/2026" }).success).toBe(true);
    expect(logs.safeParse({ ...okLogs, uploadPath: "logs 2026" }).success).toBe(false);
    const bk = h.entry("ncloud_serverless_export_backup").inputSchema;
    expect(bk.safeParse({ clusterName: "db-c1", backupName: "bk-001", bucketName: "b", uploadPath: "backups/a_b-c.1" }).success).toBe(true);
    expect(bk.safeParse({ clusterName: "db-c1", backupName: "bk-001", bucketName: "b", uploadPath: "백업" }).success).toBe(false);
  });

  it("get_operation 설명: 사용자·DB results, failures 있으면 성공 아님", () => {
    const h = harness(reg, BASE);
    const d = h.entry("ncloud_serverless_get_operation").description;
    expect(d).toContain("users, databases");
    expect(d).toContain("no failures");
    expect(d).not.toContain("cluster operations only");
  });
});

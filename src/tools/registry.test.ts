import { describe, it, expect } from "vitest";
import { NCS_OBJECT_LOCK_TOOLS } from "./storage-ncloud.js";
import {
  makeClientFactory,
  resolveGroups,
  registerGroups,
  planGroups,
  GroupManager,
  DEFAULT_GROUP_KEYS,
  TOOL_GROUPS,
  groupSupportsZone,
} from "./registry.js";

// 전 도구를 가짜 서버에 등록시켜 구조 불변식을 검사한다(API 호출·비용 없음).
interface CapturedTool {
  name: string;
  description: string | null;
  schemaKeys: string[] | null;
  annotations: Record<string, any> | undefined;
  hasHandler: boolean;
}

function captureAllTools(): CapturedTool[] {
  const captured: CapturedTool[] = [];
  const fakeServer: any = {
    // 구 API: server.tool(name, description, schema, handler) — defineTool 전환 후 사용처 0이어야 함
    tool: (...args: any[]) => {
      const name = args[0];
      const handler = args[args.length - 1];
      let schema: any;
      for (let i = 1; i < args.length - 1; i++) {
        if (args[i] && typeof args[i] === "object") schema = args[i];
      }
      captured.push({
        name,
        description: typeof args[1] === "string" ? args[1] : null,
        schemaKeys: schema ? Object.keys(schema) : null,
        annotations: undefined,
        hasHandler: typeof handler === "function",
      });
    },
    // 신 API: server.registerTool(name, config, handler) — defineTool 래퍼가 사용
    registerTool: (name: string, config: any, handler: any) => {
      captured.push({
        name,
        description: config?.description ?? null,
        schemaKeys: config?.inputSchema ? Object.keys(config.inputSchema) : null,
        annotations: config?.annotations,
        hasHandler: typeof handler === "function",
      });
    },
  };

  const creds = { accessKey: "x", secretKey: "y" };
  registerGroups(
    {
      server: fakeServer,
      client: makeClientFactory(creds, "KR"),
      regionCode: "KR",
      zone: "pub",
      creds,
      // archive 그룹까지 전부 등록되도록 env 주입
      env: { ...process.env, NCLOUD_ARCHIVE_PROJECT_ID: "p", NCLOUD_ARCHIVE_DOMAIN_ID: "d" },
    },
    resolveGroups(undefined)
  );
  return captured;
}

describe("registry: 전 도구 구조 불변식 (자동 전수 점검)", () => {
  const tools = captureAllTools();

  it("전 그룹 등록 시 도구가 1000개 이상 등록된다", () => {
    // v1.1.1에서 endpoint 수정으로 일부 모듈 도구 집합이 바뀌므로 정확값 대신 하한선으로 확인
    expect(tools.length).toBeGreaterThan(1000);
  });

  it("모든 도구 이름은 ncloud_ 접두사를 쓴다", () => {
    const bad = tools.filter((t) => !t.name.startsWith("ncloud_")).map((t) => t.name);
    expect(bad).toEqual([]);
  });

  it("모든 도구는 zod 파라미터 스키마를 가진다", () => {
    const noSchema = tools.filter((t) => t.schemaKeys === null).map((t) => t.name);
    expect(noSchema).toEqual([]);
  });

  it("모든 도구는 핸들러를 가진다", () => {
    const noHandler = tools.filter((t) => !t.hasHandler).map((t) => t.name);
    expect(noHandler).toEqual([]);
  });

  it("도구 이름은 중복되지 않는다", () => {
    const names = tools.map((t) => t.name);
    const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
    expect(dupes).toEqual([]);
  });

  it("그룹 키는 중복되지 않고 common은 always", () => {
    const keys = TOOL_GROUPS.map((g) => g.key);
    expect([...new Set(keys)].length).toBe(keys.length);
    expect(TOOL_GROUPS.find((g) => g.key === "common")?.always).toBe(true);
  });

  // 파괴적 도구(delete/terminate/remove/destroy)는 confirm 게이트(CLAUDE.md 컨벤션 #5)를 가져야 한다.
  // pca/kms 5개 갭을 수정 완료하여 예외 목록은 비어 있다 — 이제 전수 통과를 단언한다.
  it("모든 파괴적 도구는 confirm 파라미터를 가진다 (예외 없음)", () => {
    const destructiveRe = /(delete|terminate|remove|destroy)/i;
    const missing = tools
      .filter((t) => destructiveRe.test(t.name))
      .filter((t) => !(t.schemaKeys && t.schemaKeys.includes("confirm")))
      .map((t) => t.name);
    expect(missing).toEqual([]);
  });

  // ─── MCP tool annotations 불변식 (defineTool 휴리스틱, DESIGN_mid-term §3) ────

  it("모든 도구는 registerTool 경유로 annotations를 가진다 (server.tool 직접 호출 0건)", () => {
    const noAnnotations = tools.filter((t) => t.annotations === undefined).map((t) => t.name);
    expect(noAnnotations).toEqual([]);
  });

  it("파괴적 이름 패턴(delete/terminate/remove/destroy) 도구는 destructiveHint === true", () => {
    const destructiveRe = /(delete|terminate|remove|destroy)/i;
    const wrong = tools
      .filter((t) => destructiveRe.test(t.name))
      .filter((t) => t.annotations?.destructiveHint !== true)
      .map((t) => t.name);
    expect(wrong).toEqual([]);
  });

  it("readOnlyHint: true 도구에 destructiveHint: true가 공존하지 않는다", () => {
    const conflicted = tools
      .filter((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === true)
      .map((t) => t.name);
    expect(conflicted).toEqual([]);
  });

  // 기존 hook이 하던 검사를 테스트로 승격 — 표기 변형(⚠️ Destructive / [⚠️ DESTRUCTIVE]) 허용
  it("파괴적 도구 description에 ⚠️ Destructive 경고 문구가 존재한다", () => {
    const destructiveRe = /(delete|terminate|remove|destroy)/i;
    const missing = tools
      .filter((t) => destructiveRe.test(t.name))
      .filter((t) => !(t.description && t.description.includes("⚠️") && /destructive/i.test(t.description)))
      .map((t) => t.name);
    expect(missing).toEqual([]);
  });

  // ─── confirm 게이트 ↔ destructiveHint 불변식 (DESIGN_post-1.4.0 §2, v1.5.0) ───
  //
  // confirm 게이트가 defineTool(`destructive` 옵션)로 추출된 뒤의 핵심 불변식.
  // 게이트의 단일 진실 공급원은 이제 annotations(`destructiveHint`)와 `confirm` 파라미터다.

  // 의도적으로 confirm 게이트를 두지 않는 파괴-동사 도구의 명시적 예외 목록.
  // (데이터 삭제가 아니라 라이프사이클/캐시/인증서 조작 — 원 설계상 비게이트)
  const CONFIRM_GATE_ALLOWLIST = new Set([
    "ncloud_dataforest_kill_container", // 실행 중 컨테이너 강제 종료(재기동 가능)
    "ncloud_dataforest_kill_master", // 마스터 프로세스 강제 종료(재기동 가능)
    "ncloud_edge_purge", // CDN 캐시 무효화(데이터 손실 아님)
    "ncloud_pca_revoke_end_cert", // 인증서 폐기(별도 도구 흐름)
  ]);

  it("confirm 파라미터를 가진 도구는 destructiveHint: true를 가진다 (게이트 ⇒ 파괴 힌트)", () => {
    const wrong = tools
      .filter((t) => t.schemaKeys?.includes("confirm"))
      .filter((t) => t.annotations?.destructiveHint !== true)
      .map((t) => t.name);
    expect(wrong).toEqual([]);
  });

  it("destructiveHint: true 도구는 confirm 게이트를 가진다 (allowlist 제외)", () => {
    // 새 파괴 도구를 confirm 없이 추가하면(=destructiveHint만 부여) 여기서 잡힌다.
    const missing = tools
      .filter((t) => t.annotations?.destructiveHint === true)
      .filter((t) => !t.schemaKeys?.includes("confirm"))
      .filter((t) => !CONFIRM_GATE_ALLOWLIST.has(t.name))
      .map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it("allowlist는 실재하고 비게이트 상태다 (목록이 낡지 않도록)", () => {
    // allowlist에 올렸으나 이제 게이트가 생겼거나(불필요) 사라진 도구(오타)를 잡는다.
    const stale: string[] = [];
    for (const name of CONFIRM_GATE_ALLOWLIST) {
      const t = tools.find((x) => x.name === name);
      if (!t) stale.push(`${name} (도구 없음)`);
      else if (t.schemaKeys?.includes("confirm")) stale.push(`${name} (confirm 생김 → allowlist 불필요)`);
    }
    expect(stale).toEqual([]);
  });
});

describe("makeClientFactory: setRegionAll 전파 (Task 4)", () => {
  const creds = { accessKey: "x", secretKey: "y" };

  it("서로 다른 base URL 클라이언트 모두에 리전 변경이 전파된다", () => {
    const factory = makeClientFactory(creds, "KR");
    const a = factory("https://cw.apigw.ntruss.com");
    const b = factory("https://nks.apigw.ntruss.com");
    expect(a.getRegionCode()).toBe("KR");
    expect(b.getRegionCode()).toBe("KR");

    factory.setRegionAll("JPN");

    expect(a.getRegionCode()).toBe("JPN");
    expect(b.getRegionCode()).toBe("JPN");
    expect(factory.getRegionCode()).toBe("JPN");
  });

  it("setRegionAll 이후 새로 생성된 클라이언트도 전파된 리전으로 만들어진다", () => {
    const factory = makeClientFactory(creds, "KR");
    factory.setRegionAll("JPN");

    const fresh = factory("https://billingapi.apigw.ntruss.com");
    expect(fresh.getRegionCode()).toBe("JPN");
  });

  it("같은 base URL 은 memoize 되어 동일 인스턴스를 반환한다", () => {
    const factory = makeClientFactory(creds, "KR");
    const a = factory("https://cw.apigw.ntruss.com");
    const b = factory("https://cw.apigw.ntruss.com");
    expect(a).toBe(b);
  });
});

// ─── 존 통합 (민간존 public / 공공존 gov) ─────────────────────────────────────
describe("makeClientFactory: 존별 기본 게이트웨이", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  const baseUrlOf = (c: unknown) => (c as { baseUrl: string }).baseUrl;

  it("zone 생략 = public, 기본 base URL 은 민간존 게이트웨이(하위호환)", () => {
    const factory = makeClientFactory(creds, "KR", undefined, {});
    expect(factory.getZone()).toBe("pub");
    expect(baseUrlOf(factory())).toBe("https://ncloud.apigw.ntruss.com");
  });
  it("zone=gov 이면 기본 base URL 은 공공존 게이트웨이", () => {
    const factory = makeClientFactory(creds, "KR", "gov", {});
    expect(factory.getZone()).toBe("gov");
    expect(baseUrlOf(factory())).toBe("https://ncloud.apigw.gov-ntruss.com");
  });
  it("NCLOUD_API_URL 은 존과 무관하게 기본 base URL 을 덮어쓴다", () => {
    const factory = makeClientFactory(creds, "KR", "gov", { NCLOUD_API_URL: "https://proxy.local" });
    expect(baseUrlOf(factory())).toBe("https://proxy.local");
  });
});

describe("common 그룹: 존별 리전 카탈로그", () => {
  const creds = { accessKey: "x", secretKey: "y" };

  function captureCommon(zone: "pub" | "gov") {
    const captured: CapturedTool[] = [];
    const fakeServer: any = {
      registerTool: (name: string, config: any, handler: any) => {
        captured.push({
          name,
          description: config?.description ?? null,
          schemaKeys: config?.inputSchema ? Object.keys(config.inputSchema) : null,
          annotations: config?.annotations,
          hasHandler: typeof handler === "function",
        });
      },
    };
    registerGroups(
      {
        server: fakeServer,
        client: makeClientFactory(creds, "KR", zone, {}),
        regionCode: "KR",
        zone,
        creds,
        env: {},
      },
      TOOL_GROUPS.filter((g) => g.key === "common")
    );
    return captured;
  }

  it("pub: set_region description 은 v1.16.0 문구와 글자 단위로 동일하다(회귀 방지)", () => {
    const tool = captureCommon("pub").find((t) => t.name === "ncloud_set_region")!;
    expect(tool.description).toBe(
      "Set the active Ncloud region by code (KR, JPN, SGN, USWN, DEN) or Korean name (한국, 일본, 싱가포르, 미국, 독일)"
    );
  });
  it("gov: set_region description 은 KR/KRS 만 안내하고 글로벌 리전을 언급하지 않는다", () => {
    const tool = captureCommon("gov").find((t) => t.name === "ncloud_set_region")!;
    expect(tool.description).toContain("(Gov)");
    expect(tool.description).toContain("KR, KRS");
    expect(tool.description).toContain("한국, 한국남부");
    expect(tool.description).not.toMatch(/JPN|SGN|USWN|DEN/);
  });
  it("common 도구 이름 집합은 존과 무관하게 동일하다", () => {
    const pub = captureCommon("pub").map((t) => t.name).sort();
    const gov = captureCommon("gov").map((t) => t.name).sort();
    expect(gov).toEqual(pub);
  });
});

describe("compute 그룹: 존별 Cloud Functions API 버전", () => {
  const creds = { accessKey: "x", secretKey: "y" };

  function captureCompute(zone: "pub" | "gov") {
    const captured: CapturedTool[] = [];
    const fakeServer: any = {
      registerTool: (name: string, config: any, handler: any) => {
        captured.push({
          name,
          description: config?.description ?? null,
          schemaKeys: config?.inputSchema ? Object.keys(config.inputSchema) : null,
          annotations: config?.annotations,
          hasHandler: typeof handler === "function",
        });
      },
    };
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, "KR", zone, {}), regionCode: "KR", zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "compute")
    );
    return captured;
  }

  it("pub: Cloud Functions 는 API v2.1 (/ncf/api/v2)", () => {
    const t = captureCompute("pub").find((x) => x.name === "ncloud_functions_create_action")!;
    expect(t.description).toContain("/ncf/api/v2");
    expect(t.description).toContain("v2.1");
  });
  it("gov: Cloud Functions 는 API v2.0 (/api/v2, Classic 전용), 트리거는 cron/github 만", () => {
    const tools = captureCompute("gov");
    const action = tools.find((x) => x.name === "ncloud_functions_create_action")!;
    expect(action.description).toContain("v2.0");
    expect(action.description).toContain("Classic");
    const trigger = tools.find((x) => x.name === "ncloud_functions_create_trigger")!;
    expect(trigger.description).toContain("only cron and github");
    expect(trigger.description).not.toContain("object_storage →");
  });
  it("compute 도구 이름 집합은 public/gov 에서 동일하다", () => {
    const pub = captureCompute("pub").map((t) => t.name).sort();
    const gov = captureCompute("gov").map((t) => t.name).sort();
    expect(gov).toEqual(pub);
    expect(pub).toContain("ncloud_change_block_storage_size");
  });
  it("fin: Fabric Cluster 7종만 빠지고(스냅샷 생성/삭제/상세·반납 보호는 금융존 가이드에 있음 — compute-vserve-snapshot-*, setblockstoragereturnprotection), Cloud Functions 는 v2.1(VPC 전용, platform 쿼리 없음)", () => {
    const pub = captureCompute("pub");
    const fin = captureCompute("fin" as any);
    const notInFin = ["ncloud_list_fabric_clusters", "ncloud_get_fabric_cluster_detail", "ncloud_get_fabric_cluster_pools", "ncloud_create_fabric_cluster", "ncloud_update_fabric_cluster", "ncloud_change_fabric_cluster_servers", "ncloud_delete_fabric_cluster"];
    const finNames = fin.map((t) => t.name);
    for (const t of notInFin) { expect(pub.map((x) => x.name)).toContain(t); expect(finNames).not.toContain(t); }
    for (const t of ["ncloud_list_snapshots", "ncloud_create_snapshot", "ncloud_delete_snapshots", "ncloud_get_snapshot_detail", "ncloud_set_block_storage_protection"]) expect(finNames).toContain(t);
    expect(finNames.sort()).toEqual(pub.map((t) => t.name).filter((n) => !notInFin.includes(n)).sort());
    const cf = fin.find((t) => t.name === "ncloud_functions_create_action")!;
    expect(cf.description).toContain("/ncf/api/v2");
    expect(cf.description).not.toContain("Classic only");
  });
});

describe("network 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  const LISTENER_CERT_TOOLS = [
    "ncloud_add_lb_listener_certificate",
    "ncloud_remove_lb_listener_certificate",
    "ncloud_list_lb_listener_certificates",
  ];

  function captureNetwork(zone: "pub" | "gov") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, "KR", zone, {}), regionCode: "KR", zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "network")
    );
    return names;
  }

  // 2026-11-24 민간존·금융존 릴리스: Transit VPC Connect · Service Function Chain · Endpoint Route Table — 공공존 미제공.
  const isTransitVpc = (n: string) => /transit_vpc_connect|service_function_chain|endpoint_route_table/.test(n);

  it("pub: LB 리스너 인증서 도구 3종이 등록된다", () => {
    const names = captureNetwork("pub");
    for (const t of LISTENER_CERT_TOOLS) expect(names).toContain(t);
  });
  it("Transit VPC 계열 24개 도구(6+6+12): pub·fin 에 같은 집합, gov 에는 없다", () => {
    const pub = captureNetwork("pub").filter(isTransitVpc);
    expect(pub.length).toBe(24);
    expect(captureNetwork("fin" as any).filter(isTransitVpc).sort()).toEqual(pub.sort());
    expect(captureNetwork("gov").some(isTransitVpc)).toBe(false);
  });
  it("create_vpc vpcTypeCode · subnet SFC: pub·fin 만", () => {
    const schemaOf = (zone: string, tool: string) => {
      let shape: any;
      const fakeServer: any = { registerTool: (name: string, cfg: any) => { if (name === tool) shape = cfg.inputSchema; } };
      registerGroups(
        { server: fakeServer, client: makeClientFactory(creds, "KR", zone as any, {}), regionCode: "KR", zone: zone as any, creds, env: {} },
        TOOL_GROUPS.filter((g) => g.key === "network")
      );
      return shape;
    };
    for (const zone of ["pub", "fin"]) {
      expect(Object.keys(schemaOf(zone, "ncloud_create_vpc"))).toContain("vpcTypeCode");
      expect(schemaOf(zone, "ncloud_create_subnet").usageTypeCode.description).toContain("SFC");
    }
    expect(Object.keys(schemaOf("gov", "ncloud_create_vpc"))).not.toContain("vpcTypeCode");
    expect(schemaOf("gov", "ncloud_create_subnet").usageTypeCode.description).not.toContain("SFC");
  });
  it("gov: 리스너 인증서 도구 3종만 빠지고, Global DNS 는 v2(추가 도구 포함) — 나머지는 public 과 동일", () => {
    const pub = captureNetwork("pub").filter((n) => !isTransitVpc(n));
    const gov = captureNetwork("gov");
    const isDns = (n: string) => n.startsWith("ncloud_dns_");
    for (const t of LISTENER_CERT_TOOLS) expect(gov).not.toContain(t);
    expect(gov.filter((n) => !isDns(n)).sort()).toEqual(pub.filter((n) => !LISTENER_CERT_TOOLS.includes(n) && !isDns(n)).sort());
    // 공공존 Global DNS v2(2026-10-22): v1 도구 이름은 모두 재사용, v2 전용 도구가 추가된다.
    const pubDns = pub.filter(isDns);
    const govDns = gov.filter(isDns);
    for (const t of pubDns) expect(govDns).toContain(t);
    expect(govDns).toContain("ncloud_dns_get_domain_operation");
    expect(govDns).toContain("ncloud_dns_get_record_operation");
  });
  it("fin: Global Traffic Manager 만 빠지고(금융존 미제공) 리스너 인증서·Transit VPC 포함 나머지는 public 과 동일", () => {
    const pub = captureNetwork("pub");
    const fin = captureNetwork("fin" as any);
    const isGtm = (n: string) => n.startsWith("ncloud_gtm_");
    expect(pub.some(isGtm)).toBe(true);
    expect(fin.some(isGtm)).toBe(false);
    for (const t of LISTENER_CERT_TOOLS) expect(fin).toContain(t);
    expect(fin.sort()).toEqual(pub.filter((n) => !isGtm(n)).sort());
  });
});

describe("storage 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };

  function captureStorage(zone: "pub" | "gov") {
    const captured: CapturedTool[] = [];
    const fakeServer: any = {
      registerTool: (name: string, config: any, handler: any) => {
        captured.push({ name, description: config?.description ?? null, schemaKeys: null, annotations: config?.annotations, hasHandler: typeof handler === "function" });
      },
    };
    registerGroups(
      {
        server: fakeServer,
        client: makeClientFactory(creds, "KR", zone, {}),
        regionCode: "KR",
        zone,
        creds,
        env: { NCLOUD_ARCHIVE_PROJECT_ID: "p", NCLOUD_ARCHIVE_DOMAIN_ID: "d" },
      },
      TOOL_GROUPS.filter((g) => g.key === "storage")
    );
    return captured;
  }

  it("도구 이름 집합은 존과 무관하게 동일하다 (Object·Ncloud·NAS·Archive 모두 공공존 제공)", () => {
    const pub = captureStorage("pub").map((t) => t.name).sort();
    const gov = captureStorage("gov").map((t) => t.name).sort();
    expect(gov).toEqual(pub);
    expect(pub.some((n) => n.startsWith("ncloud_ncs_"))).toBe(true);
    expect(pub.some((n) => n.includes("archive"))).toBe(true);
  });
  it("Object Lock 도구 6종은 공공존에도 등록된다 (api-gov 2026-10-22 개정판에 6개 오퍼레이션 모두 있음)", () => {
    const gov = captureStorage("gov").map((t) => t.name);
    for (const t of NCS_OBJECT_LOCK_TOOLS) expect(gov).toContain(t);
  });
  it("fin: Object Storage + NAS 만 등록되고 Ncloud Storage·Archive 도구는 없다", () => {
    const fin = captureStorage("fin" as any).map((t) => t.name);
    const pub = captureStorage("pub").map((t) => t.name);
    expect(fin.some((n) => n.startsWith("ncloud_ncs_"))).toBe(false);
    expect(fin.some((n) => n.includes("archive"))).toBe(false);
    expect(fin).toContain("ncloud_list_buckets");
    expect(fin).toContain("ncloud_list_nas_volumes");
    expect(fin.sort()).toEqual(pub.filter((n) => !n.startsWith("ncloud_ncs_") && !n.includes("archive")).sort());
  });
  it("Ncloud Storage description 은 존의 호스트를 안내한다", () => {
    const pub = captureStorage("pub").find((t) => t.name === "ncloud_ncs_list_buckets")!;
    const gov = captureStorage("gov").find((t) => t.name === "ncloud_ncs_list_buckets")!;
    expect(pub.description).toContain("kr.ncloudstorage.com");
    expect(pub.description).not.toContain("gov-");
    expect(gov.description).toContain("kr.gov-ncloudstorage.com");
  });
});

describe("monitoring 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureMonitoring(zone: "pub" | "gov" | "fin") {
    const captured: CapturedTool[] = [];
    const fakeServer: any = {
      registerTool: (name: string, config: any, handler: any) => {
        captured.push({ name, description: config?.description ?? null, schemaKeys: config?.inputSchema ? Object.keys(config.inputSchema) : null, annotations: config?.annotations, hasHandler: typeof handler === "function" });
      },
    };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "monitoring")
    );
    return captured;
  }
  const METRIC_EXPORT_TOOLS = [
    "ncloud_list_metric_exports", "ncloud_get_metric_export", "ncloud_get_metric_export_failed_status",
    "ncloud_create_metric_export", "ncloud_update_metric_export", "ncloud_delete_metric_export",
  ];
  it("도구 이름 집합은 민간·공공존에서 동일하다 (Cloud Insight v1·Log Analytics 오퍼레이션 목록 동일)", () => {
    const pub = captureMonitoring("pub").map((t) => t.name).sort();
    const gov = captureMonitoring("gov").map((t) => t.name).sort();
    expect(gov).toEqual(pub);
    expect(pub).toContain("ncloud_search_logs");
    expect(pub).toContain("ncloud_set_server_log_collection");
    for (const t of [...METRIC_EXPORT_TOOLS, "ncloud_delete_server_log_collection"]) expect(pub).not.toContain(t);
  });
  it("fin: 민간존 도구 전부 + Metric Export 6종 + 서버 로그 수집 해제 (금융존 가이드 전용)", () => {
    const pub = captureMonitoring("pub").map((t) => t.name).sort();
    const fin = captureMonitoring("fin").map((t) => t.name).sort();
    expect(fin).toEqual([...pub, ...METRIC_EXPORT_TOOLS, "ncloud_delete_server_log_collection"].sort());
  });
});

describe("governance 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureGovernance(zone: "pub" | "gov" | "fin") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "governance")
    );
    return names;
  }
  it("pub: Cloud Advisor + WMS 모두 등록", () => {
    const names = captureGovernance("pub");
    expect(names.some((n) => n.startsWith("ncloud_advisor_"))).toBe(true);
    expect(names).toContain("ncloud_wms_list_monitors");
  });
  it("gov: Cloud Advisor 만 빠지고, Sub Account 는 v2(v1 이름 전부 재사용 + 추가)·SSO 신규 — 나머지 집합은 public 이 전부 포함", () => {
    const pub = captureGovernance("pub");
    const gov = captureGovernance("gov");
    expect(gov.some((n) => n.startsWith("ncloud_advisor_"))).toBe(false);
    // 공공존 2026-10-22: Sub Account v2 는 v1 도구 이름을 모두 재사용하므로, Cloud Advisor 를 뺀 pub 집합은 gov 에 전부 있다.
    // 2026-12-01 역할 도구 확장(v1 16개 + v2 11개)도 같은 이름을 쓴다 — 일괄 상태·Account 대상 조회·역할 태그·전환 가능 역할.
    for (const t of pub.filter((n) => !n.startsWith("ncloud_advisor_"))) expect(gov).toContain(t);
    // v2·SSO 로 늘어난 도구는 pub 에 없다.
    const added = gov.filter((n) => !pub.includes(n));
    expect(added).toContain("ncloud_update_sub_account");
    expect(added).toContain("ncloud_sso_list_users");
    // v2 에만 있는 전환 가능 역할 단건 조회·단건 삭제.
    expect(added).toContain("ncloud_get_switchable_role");
    expect(added).toContain("ncloud_delete_switchable_role");
    expect(new Set(gov).size).toBe(gov.length); // v1/v2 중복 등록 없음
  });
  it("pub·fin: SSO 미등록(공공존 전용)", () => {
    expect(captureGovernance("pub").some((n) => n.startsWith("ncloud_sso_"))).toBe(false);
    expect(captureGovernance("fin").some((n) => n.startsWith("ncloud_sso_"))).toBe(false);
  });
  it("fin: pub 에서 Cloud Advisor 만 뺀 집합 (Sub Account v1 유지, 구현된 Activity Tracer/Resource Manager/WMS op 는 금융존 가이드에 모두 있음)", () => {
    const pub = captureGovernance("pub");
    const fin = captureGovernance("fin").sort();
    expect(fin).toEqual(pub.filter((n) => !n.startsWith("ncloud_advisor_")).sort());
    expect(fin).toContain("ncloud_list_sub_accounts");
    expect(fin).toContain("ncloud_wms_list_monitors");
  });
});

describe("devtools 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureDevtools(zone: "pub" | "gov" | "fin") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "devtools")
    );
    return names;
  }
  it("도구 이름 집합은 존과 무관하게 동일하다 (SourceCommit/Build/Deploy/Pipeline 세 존 모두 제공, 81 페이지 동일)", () => {
    const pub = captureDevtools("pub").sort();
    expect(captureDevtools("gov").sort()).toEqual(pub);
    expect(captureDevtools("fin").sort()).toEqual(pub);
    expect(pub.length).toBeGreaterThan(20);
  });
});

describe("analytics 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureAnalytics(zone: "pub" | "gov" | "fin") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "analytics")
    );
    return names;
  }
  const PUBLIC_ONLY_PREFIXES = ["ncloud_datastream_", "ncloud_datacatalog_", "ncloud_dataforest_", "ncloud_dataflow_", "ncloud_dataquery_", "ncloud_datafence_", "ncloud_databox_"];
  const isDataService = (n: string) => PUBLIC_ONLY_PREFIXES.some((p) => n.startsWith(p));
  it("pub: Data Stream/Catalog/Forest/Flow/Query 와 SES/CDSS G3 도구가 모두 등록된다", () => {
    const names = captureAnalytics("pub");
    for (const p of PUBLIC_ONLY_PREFIXES) expect(names.some((n) => n.startsWith(p)), p).toBe(true);
    expect(names).toContain("ncloud_ses_create_cluster_g3");
    expect(names).toContain("ncloud_cdss_create_cluster_g3");
  });
  it("gov: Data* 서비스와 SES 8종·CDSS 6종(민간존 전용 오퍼레이션)만 빠지고 나머지는 동일", () => {
    const pub = captureAnalytics("pub");
    const gov = captureAnalytics("gov");
    expect(gov.some(isDataService)).toBe(false);
    const sesOnly = ["ncloud_ses_get_cluster_detail", "ncloud_ses_get_server_generations", "ncloud_ses_get_server_specs", "ncloud_ses_get_cluster_server_images", "ncloud_ses_get_subnet_list_g3", "ncloud_ses_create_cluster_g3", "ncloud_ses_get_node_spec_for_change_g3", "ncloud_ses_change_disk_size", "ncloud_ses_get_node_storage"];
    // cdss-getclusternodestorage 는 민간·금융존 인덱스에만, restartCMAKService 는 공공존 가이드에만 있다(2026-10-02).
    const cdssOnly = ["ncloud_cdss_create_cluster_g3", "ncloud_cdss_get_subnet_list_g3", "ncloud_cdss_get_node_spec_for_change_g3", "ncloud_cdss_get_server_generations", "ncloud_cdss_get_server_spec_list", "ncloud_cdss_get_cluster_server_images", "ncloud_cdss_get_node_storage"];
    const cdssGovOnly = ["ncloud_cdss_restart_cmak_service"];
    for (const t of [...sesOnly, ...cdssOnly]) { expect(pub).toContain(t); expect(gov).not.toContain(t); }
    for (const t of cdssGovOnly) { expect(pub).not.toContain(t); expect(gov).toContain(t); }
    const expected = [...pub.filter((n) => !isDataService(n) && !sesOnly.includes(n) && !cdssOnly.includes(n)), ...cdssGovOnly].sort();
    expect(gov.sort()).toEqual(expected);
    expect(gov).toContain("ncloud_ses_list_clusters");
    expect(gov).toContain("ncloud_cdss_list_clusters");
    expect(gov.some((n) => n.startsWith("ncloud_hadoop_") || n.includes("hadoop"))).toBe(true);
  });
  it("fin: gov 와 같되 CDSS 노드 스토리지(금융존 가이드 있음)만 추가되고 CMAK 재시작(공공존 전용)은 빠진다", () => {
    const gov = captureAnalytics("gov").sort();
    const fin = captureAnalytics("fin").sort();
    expect(fin).toContain("ncloud_cdss_get_node_storage");
    expect(fin).not.toContain("ncloud_cdss_restart_cmak_service");
    expect(fin).not.toContain("ncloud_ses_get_node_storage");
    expect(fin.filter((n) => n !== "ncloud_cdss_get_node_storage")).toEqual(gov.filter((n) => n !== "ncloud_cdss_restart_cmak_service"));
    expect(fin).toContain("ncloud_ses_list_clusters");
    expect(fin).not.toContain("ncloud_ses_create_cluster_g3");
  });
});

describe("media 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureMedia(zone: "pub" | "gov" | "fin") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "media")
    );
    return names;
  }
  it("pub: VOD Station·Live Station·Multi DRM(복제 포함) 등록, Image Optimizer 는 어느 존 가이드에도 없어 제거됨", () => {
    const names = captureMedia("pub");
    expect(names).toContain("ncloud_vodstation_update_channel");
    expect(names.some((n) => n.startsWith("ncloud_livestation_"))).toBe(true);
    expect(names).toContain("ncloud_drm_list_sites");
    expect(names).toContain("ncloud_drm_copy_policy");
    expect(names.some((n) => n.startsWith("ncloud_imageoptimizer_"))).toBe(false);
  });
  it("gov: Live Station·VOD 채널 수정·DRM 정책 복제만 빠지고 나머지는 동일", () => {
    const pub = captureMedia("pub");
    const gov = captureMedia("gov");
    const publicOnly = (n: string) => n.startsWith("ncloud_livestation_") || n === "ncloud_vodstation_update_channel" || n === "ncloud_drm_copy_policy";
    expect(gov.some(publicOnly)).toBe(false);
    expect(gov.sort()).toEqual(pub.filter((n) => !publicOnly(n)).sort());
    expect(gov).toContain("ncloud_vodstation_list_channels");
    expect(gov).toContain("ncloud_drm_get_license_statistics");
  });
  it("fin: VOD Station(채널 수정 포함)·Live Station 만 등록, Multi DRM 은 금융존 가이드에 없어 빠진다", () => {
    const pub = captureMedia("pub");
    const fin = captureMedia("fin");
    const notInFin = (n: string) => n.startsWith("ncloud_drm_");
    expect(fin.some(notInFin)).toBe(false);
    expect(fin.sort()).toEqual(pub.filter((n) => !notInFin(n)).sort());
    expect(fin).toContain("ncloud_vodstation_update_channel");
    expect(fin).toContain("ncloud_livestation_list_channels");
  });
});

describe("cdn 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureCdn(zone: "pub" | "gov" | "fin") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, "KR", zone, {}), regionCode: "KR", zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "cdn")
    );
    return names;
  }
  it("pub·gov: Global Edge 도구 집합이 동일하고 CDN+/Global CDN 도구는 없다 (민간 종료, 공공 2026-12-31 종료 예정)", () => {
    const pub = captureCdn("pub").sort();
    const gov = captureCdn("gov").sort();
    expect(gov).toEqual(pub);
    expect(pub.length).toBeGreaterThan(10);
    expect(pub.some((n) => /cdnplus|cdn_plus|globalcdn|global_cdn/.test(n))).toBe(false);
  });
  it("fin: Global Edge 없이 CDN+ 5종만 (api-fin cdnplus 개요 — 종료 공지 없음)", () => {
    const fin = captureCdn("fin").sort();
    expect(fin).toEqual([
      "ncloud_cdnplus_list_instances", "ncloud_cdnplus_get_monitoring", "ncloud_cdnplus_get_usage",
      "ncloud_cdnplus_request_purge", "ncloud_cdnplus_get_purge_history",
    ].sort());
  });
});

describe("security 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureSecurity(zone: "pub" | "gov" | "fin") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "security")
    );
    return names;
  }
  it("fin: Certificate Manager 3종 + KMS 암·복호화 6종만 (Private CA·Security Monitoring·KMS 2.0 은 금융존 가이드에 없음)", () => {
    const fin = captureSecurity("fin").sort();
    expect(fin).toEqual([
      "ncloud_list_certificates", "ncloud_register_external_certificate", "ncloud_delete_certificate",
      "ncloud_kms_encrypt", "ncloud_kms_decrypt", "ncloud_kms_create_custom_key", "ncloud_kms_reencrypt", "ncloud_kms_sign", "ncloud_kms_verify",
    ].sort());
  });
  it("gov 에만 사설 인증서 발급(issuePrivate)이 추가되고, pub 에만 KMS 키 리전 이전(migrate-key)·Certificate Manager 2.0(ncloud_cm2_*)이 있으며 나머지는 동일", () => {
    const pub = captureSecurity("pub");
    const gov = captureSecurity("gov");
    expect(pub).not.toContain("ncloud_issue_private_certificate");
    expect(gov).toContain("ncloud_issue_private_certificate");
    expect(pub).toContain("ncloud_kms_migrate_key");
    expect(gov).not.toContain("ncloud_kms_migrate_key");
    const cm2 = pub.filter((n) => n.startsWith("ncloud_cm2_"));
    expect(cm2.length).toBe(23);
    expect(gov.some((n) => n.startsWith("ncloud_cm2_"))).toBe(false);
    expect(captureSecurity("fin").some((n) => n.startsWith("ncloud_cm2_"))).toBe(false);
    // Secret Manager 는 민간존 전용(secretmanager-api-overview; 공공·금융 인덱스에 없음)
    expect(pub.filter((n) => n.startsWith("ncloud_secret_")).length).toBe(32);
    expect(gov.some((n) => n.startsWith("ncloud_secret_"))).toBe(false);
    expect(captureSecurity("fin").some((n) => n.startsWith("ncloud_secret_"))).toBe(false);
    const pubOnly = (n: string) => n === "ncloud_kms_migrate_key" || n.startsWith("ncloud_cm2_") || n.startsWith("ncloud_secret_");
    expect(gov.filter((n) => n !== "ncloud_issue_private_certificate").sort()).toEqual(pub.filter((n) => !pubOnly(n)).sort());
    expect(pub).toContain("ncloud_kms_create_key");
  });
});

describe("application 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureApplication(zone: "pub" | "gov" | "fin") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "application")
    );
    return names;
  }
  it("fin: gov 와 동일 집합 (SENS 메일 채널 없음, Mailer 는 별개 정식 서비스로 발송·조회 포함)", () => {
    const gov = captureApplication("gov").sort();
    const fin = captureApplication("fin").sort();
    expect(fin).toEqual(gov);
    expect(fin).toContain("ncloud_mailer_send_mail");
    expect(fin).not.toContain("ncloud_sens_send_mail");
    expect(fin).toContain("ncloud_apigw_list_products");
  });
  const SENS_MAIL = ["ncloud_sens_send_mail", "ncloud_sens_list_mail_requests", "ncloud_sens_get_mail_request", "ncloud_sens_list_mails", "ncloud_sens_get_mail"];
  const MAILER_GOV = ["ncloud_mailer_send_mail", "ncloud_mailer_get_request_status", "ncloud_mailer_list_requests", "ncloud_mailer_list_mails", "ncloud_mailer_get_mail"];
  it("pub: SENS 메일 채널 도구 있음, Mailer 발송·조회 5종은 없음(SENS 로 통합)", () => {
    const names = captureApplication("pub");
    for (const t of SENS_MAIL) expect(names).toContain(t);
    for (const t of MAILER_GOV) expect(names).not.toContain(t);
    expect(names).toContain("ncloud_mailer_get_template");
    expect(names).toContain("ncloud_sens_list_projects");
  });
  it("gov: SENS 메일 채널 도구 없음, Mailer 발송·조회 5종 추가, 나머지는 동일", () => {
    const pub = captureApplication("pub");
    const gov = captureApplication("gov");
    for (const t of SENS_MAIL) expect(gov).not.toContain(t);
    for (const t of MAILER_GOV) expect(gov).toContain(t);
    expect(gov).toContain("ncloud_sens_list_projects");
    expect(gov).toContain("ncloud_sens_send_brandmessage");
    expect(gov.filter((n) => !MAILER_GOV.includes(n)).sort()).toEqual(pub.filter((n) => !SENS_MAIL.includes(n)).sort());
  });
});

describe("billing 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureBilling(zone: "pub" | "gov" | "fin") {
    const captured: CapturedTool[] = [];
    const fakeServer: any = {
      registerTool: (name: string, config: any, handler: any) => {
        captured.push({ name, description: config?.description ?? null, schemaKeys: config?.inputSchema ? Object.keys(config.inputSchema) : null, annotations: config?.annotations, hasHandler: typeof handler === "function" });
      },
    };
    const region = zone === "fin" ? "FKR" : "KR";
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, region, zone, {}), regionCode: region, zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "billing")
    );
    return captured;
  }
  it("도구 이름 집합은 존과 무관하게 동일하다 (오퍼레이션 20종 세 존 동일)", () => {
    const pub = captureBilling("pub").map((t) => t.name).sort();
    expect(captureBilling("gov").map((t) => t.name).sort()).toEqual(pub);
    expect(captureBilling("fin").map((t) => t.name).sort()).toEqual(pub);
    expect(pub.length).toBeGreaterThan(10);
  });
});

// ─── 금융존: 그룹별 가이드 대조 전에는 common 만 ─────────────────────────────────
describe("금융존(fin): 그룹 존 게이트", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function manager(zone: "pub" | "gov" | "fin", rawEnv?: string) {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    const ctx = { server: fakeServer, client: makeClientFactory(creds, zone === "fin" ? "FKR" : "KR", zone, {}), regionCode: zone === "fin" ? "FKR" : "KR", zone, creds, env: {} };
    const m = new GroupManager(ctx, planGroups(rawEnv));
    return { m, names };
  }
  const finGroups = TOOL_GROUPS.filter((g) => groupSupportsZone(g, "fin")).map((g) => g.key);
  const gatedGroup = TOOL_GROUPS.find((g) => !g.always && !groupSupportsZone(g, "fin"))?.key;

  it("fin: 시작 시 금융존 대조가 끝난 그룹만 등록되고(common 포함), set_region 은 FKR 만 안내한다", () => {
    const { m, names } = manager("fin");
    m.start();
    expect(m.enabledGroupKeys().sort()).toEqual([...finGroups].sort());
    expect(names).toContain("ncloud_set_region");
    const server2 = { registerTool: (name: string, config: any) => { if (name === "ncloud_set_region") expect(config.description).toContain("FKR"); } };
    registerGroups({ server: server2 as any, client: makeClientFactory(creds, "FKR", "fin", {}), regionCode: "FKR", zone: "fin", creds, env: {} }, TOOL_GROUPS.filter((g) => g.key === "common"));
  });
  it("fin: dynamic 모드에서 대조 전 그룹은 enable 대상·카탈로그에 나오지 않고 enable 요청은 안내로 끝난다", () => {
    const { m } = manager("fin", "dynamic");
    m.start();
    for (const k of m.enableableKeys()) expect(finGroups).toContain(k);
    for (const g of m.catalog().groups) expect(finGroups).toContain(g.key);
    if (gatedGroup) {
      expect(m.enableableKeys()).not.toContain(gatedGroup);
      const out = m.enable(gatedGroup);
      expect(out.status).toBe("unknown");
      expect(out.message).toContain("fin");
    }
  });
  it("public/gov: 존 게이트가 기존 동작을 바꾸지 않는다 (전 그룹 startup)", () => {
    for (const zone of ["pub", "gov"] as const) {
      const { m } = manager(zone);
      m.start();
      expect(m.enabledGroupKeys().length).toBe(TOOL_GROUPS.length);
    }
  });
});

// ─── 전 그룹 종합: 존별 도구 수 ────────────────────────────────────────────────
describe("전 그룹: 존별 등록 요약", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  function captureAll(zone: "pub" | "gov") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, "KR", zone, {}), regionCode: "KR", zone, creds, env: { NCLOUD_ARCHIVE_PROJECT_ID: "p", NCLOUD_ARCHIVE_DOMAIN_ID: "d" } },
      resolveGroups(undefined)
    );
    return names;
  }
  it("두 존 모두 1000개 이상 등록되고 이름이 중복되지 않는다", () => {
    for (const zone of ["pub", "gov"] as const) {
      const names = captureAll(zone);
      expect(names.length, zone).toBeGreaterThan(1000);
      expect(new Set(names).size, `${zone} duplicates`).toBe(names.length);
    }
  });
});

describe("database 그룹: 존별 등록", () => {
  const creds = { accessKey: "x", secretKey: "y" };
  const CACHE_USER_TOOLS = ["ncloud_list_cache_users", "ncloud_add_cache_users", "ncloud_change_cache_users", "ncloud_delete_cache_users"];

  function captureDatabase(zone: "pub" | "gov") {
    const names: string[] = [];
    const fakeServer: any = { registerTool: (name: string) => names.push(name) };
    registerGroups(
      { server: fakeServer, client: makeClientFactory(creds, "KR", zone, {}), regionCode: "KR", zone, creds, env: {} },
      TOOL_GROUPS.filter((g) => g.key === "database")
    );
    return names;
  }

  it("pub: Serverless 도구는 있고 Cache 사용자 도구는 없다", () => {
    const names = captureDatabase("pub");
    expect(names.some((n) => n.startsWith("ncloud_serverless_"))).toBe(true);
    for (const t of CACHE_USER_TOOLS) expect(names).not.toContain(t);
  });
  it("fin: Serverless 도구도 Cache 사용자 도구도 없고 나머지는 public 과 동일하다", () => {
    const pub = captureDatabase("pub");
    const fin = captureDatabase("fin" as any);
    expect(fin.some((n) => n.startsWith("ncloud_serverless_"))).toBe(false);
    for (const t of CACHE_USER_TOOLS) expect(fin).not.toContain(t);
    expect(fin.sort()).toEqual(pub.filter((n) => !n.startsWith("ncloud_serverless_")).sort());
  });
  it("gov: Serverless 도구는 없고(공공존 미제공) Cache 사용자 도구 4종이 추가되며, 나머지는 public 과 동일하다", () => {
    const pub = captureDatabase("pub");
    const gov = captureDatabase("gov");
    expect(gov.some((n) => n.startsWith("ncloud_serverless_"))).toBe(false);
    for (const t of CACHE_USER_TOOLS) expect(gov).toContain(t);
    const pubCore = pub.filter((n) => !n.startsWith("ncloud_serverless_")).sort();
    const govCore = gov.filter((n) => !CACHE_USER_TOOLS.includes(n)).sort();
    expect(govCore).toEqual(pubCore);
  });
});

// ─── 동적 그룹 로딩 (v1.4.0, DESIGN_long-term-dynamic-groups.md §3) ─────────────
describe("동적 그룹 로딩: planGroups / GroupManager", () => {
  const creds = { accessKey: "x", secretKey: "y" };

  // tools 를 수집하는 가짜 서버 + GroupManager 를 만든다.
  function makeManager(rawEnv: string | undefined) {
    const captured: CapturedTool[] = [];
    const fakeServer: any = {
      registerTool: (name: string, config: any, handler: any) => {
        captured.push({
          name,
          description: config?.description ?? null,
          schemaKeys: config?.inputSchema ? Object.keys(config.inputSchema) : null,
          annotations: config?.annotations,
          hasHandler: typeof handler === "function",
        });
      },
      tool: () => {
        throw new Error("server.tool 직접 호출 금지 — defineTool 경유여야 함");
      },
    };
    const plan = planGroups(rawEnv);
    const manager = new GroupManager(
      {
        server: fakeServer,
        client: makeClientFactory(creds, "KR"),
        regionCode: "KR",
        zone: "pub",
        creds,
        env: { ...process.env, NCLOUD_ARCHIVE_PROJECT_ID: "p", NCLOUD_ARCHIVE_DOMAIN_ID: "d" },
      },
      plan
    );
    return { manager, captured, names: () => captured.map((t) => t.name) };
  }

  it("dynamic 키워드는 기본 세트(common + DEFAULT_GROUP_KEYS)만 시작 ON 한다", () => {
    const { manager } = makeManager("dynamic");
    manager.start();
    expect(manager.enabledGroupKeys().sort()).toEqual(["common", ...DEFAULT_GROUP_KEYS].sort());
  });

  it("start: dynamic 모드는 메타 도구 2개를 등록한다", () => {
    const { manager, names } = makeManager("dynamic");
    manager.start();
    expect(names()).toContain("ncloud_list_tool_groups");
    expect(names()).toContain("ncloud_enable_tool_group");
  });

  it("enable 흐름: 기본 세트 시작 → enable('analytics') → 도구 등록, 증가분 = 그룹 도구 수", () => {
    const { manager, names } = makeManager("dynamic");
    manager.start();
    const before = names().length;
    const out = manager.enable("analytics");
    expect(out.status).toBe("enabled");
    expect(out.registeredToolCount).toBeGreaterThan(0);
    expect(names().length - before).toBe(out.registeredToolCount);
    expect(manager.enabledGroupKeys()).toContain("analytics");
    expect(names().some((n) => n.startsWith("ncloud_"))).toBe(true);
  });

  it("sampleTools 는 첫 N개 쏠림이 아니라 그룹 전반을 고루 대표한다", () => {
    const { manager } = makeManager("dynamic");
    manager.start();
    // governance: Activity Tracer → Cloud Advisor → Resource Manager → Sub Account 순 등록.
    // 단순 slice(0,5)면 앞쪽 모듈(get/advisor)에만 쏠리던 케이스.
    const out = manager.enable("governance");
    expect(out.status).toBe("enabled");
    const sample = out.sampleTools ?? [];
    expect(sample.length).toBeGreaterThan(0);
    // 토큰(두 번째)별 분포가 고루 퍼져야 한다(첫 모듈 쏠림이면 1~2종에 그침).
    const buckets = new Set(sample.map((n) => n.split("_")[1]));
    expect(buckets.size).toBeGreaterThanOrEqual(4);
  });

  it("멱등: 같은 그룹 2회 enable → 중복 등록 0, 정상 응답", () => {
    const { manager, names } = makeManager("dynamic");
    manager.start();
    manager.enable("analytics");
    const after1 = names().length;
    const out2 = manager.enable("analytics");
    expect(out2.status).toBe("already-enabled");
    expect(out2.registeredToolCount).toBe(0);
    expect(names().length).toBe(after1);
  });

  it("차단: all,-billing 에서 enable('billing') → 거부 응답 + 미등록", () => {
    const { manager, names } = makeManager("all,-billing");
    manager.start();
    expect(manager.enabledGroupKeys()).not.toContain("billing");
    const before = names().length;
    const out = manager.enable("billing");
    expect(out.status).toBe("blocked");
    expect(names().length).toBe(before);
    expect(names().some((n) => n.startsWith("ncloud_billing") || n.includes("list_price"))).toBe(false);
  });

  it("미지원(unknown) key: enable('nope') → unknown + 사용 가능 목록 (moved 아님)", () => {
    const { manager } = makeManager("dynamic");
    manager.start();
    const out = manager.enable("nope");
    expect(out.status).toBe("unknown");
    expect(out.availableGroups).toBeDefined();
    expect(out.availableGroups!.length).toBeGreaterThan(0);
  });

  it("moved key: enable('integration') → moved (unknown 과 분리)", () => {
    const { manager } = makeManager("dynamic");
    manager.start();
    const out = manager.enable("integration");
    expect(out.status).toBe("moved");
    expect(out.message).toMatch(/application/);
  });

  it("명시 리스트(dynamic 없음)는 잠금 — 메타 도구 미등록 (확장 불가)", () => {
    const { manager, names } = makeManager("compute,network");
    manager.start();
    expect(manager.enabledGroupKeys().sort()).toEqual(["common", "compute", "network"].sort());
    expect(names()).not.toContain("ncloud_enable_tool_group");
    expect(names()).not.toContain("ncloud_list_tool_groups");
  });

  it("dynamic 은 확장 ON(메타 등록), 같은 시작 집합이라도 명시 리스트는 잠금", () => {
    const dyn = makeManager("dynamic");
    dyn.manager.start();
    expect(dyn.names()).toContain("ncloud_enable_tool_group");

    const locked = makeManager("compute,network,database"); // dynamic 의 시작 집합과 동일하지만 잠금
    locked.manager.start();
    expect(locked.names()).not.toContain("ncloud_enable_tool_group");
  });

  it("all 모드(전부 ON)에서는 enable 대상이 없어 메타 도구 미등록", () => {
    const { manager, names } = makeManager(undefined); // 미설정 = 전체 ON
    manager.start();
    expect(manager.enableableKeys()).toEqual([]);
    expect(names()).not.toContain("ncloud_enable_tool_group");
  });

  it("catalog: 14개 그룹 + status(enabled/available/blocked) + 도구 수", () => {
    const { manager } = makeManager("all,-billing");
    manager.start();
    const cat = manager.catalog();
    expect(cat.groups.length).toBe(TOOL_GROUPS.filter((g) => !g.always).length);
    const billing = cat.groups.find((g) => g.key === "billing");
    expect(billing?.status).toBe("blocked");
    const analytics = cat.groups.find((g) => g.key === "analytics");
    expect(analytics?.status).toBe("enabled"); // all 로 켜짐
    expect(analytics?.toolCount).toBeGreaterThan(0);
  });

  // §3: 전수 불변식이 "동적으로 켜진 도구"에도 동일 적용 — enable 경유 경로로 captureAllTools 재수행
  describe("enable 경유 경로의 전수 불변식", () => {
    const { manager, captured } = makeManager("dynamic");
    manager.start();
    // 기본 세트 외 모든 그룹을 동적 enable 해 전 도구를 enable 경로로 수집
    for (const key of manager.enableableKeys()) manager.enable(key);

    it("enable 경유로도 1000개 이상 등록된다", () => {
      expect(captured.length).toBeGreaterThan(1000);
    });
    it("모든 도구는 ncloud_ 접두사", () => {
      expect(captured.filter((t) => !t.name.startsWith("ncloud_")).map((t) => t.name)).toEqual([]);
    });
    it("모든 도구는 스키마·핸들러·annotations 를 가진다", () => {
      expect(captured.filter((t) => t.schemaKeys === null).map((t) => t.name)).toEqual([]);
      expect(captured.filter((t) => !t.hasHandler).map((t) => t.name)).toEqual([]);
      expect(captured.filter((t) => t.annotations === undefined).map((t) => t.name)).toEqual([]);
    });
    it("파괴적 도구는 confirm 파라미터 + destructiveHint", () => {
      const re = /(delete|terminate|remove|destroy)/i;
      const noConfirm = captured
        .filter((t) => re.test(t.name))
        .filter((t) => !(t.schemaKeys && t.schemaKeys.includes("confirm")))
        .map((t) => t.name);
      expect(noConfirm).toEqual([]);
      const wrongHint = captured
        .filter((t) => re.test(t.name))
        .filter((t) => t.annotations?.destructiveHint !== true)
        .map((t) => t.name);
      expect(wrongHint).toEqual([]);
    });
  });
});

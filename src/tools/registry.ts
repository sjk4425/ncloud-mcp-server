/**
 * 그룹 단위 도구 레지스트리.
 *
 * 64개 서비스 모듈을 14개 그룹(+always common)으로 묶고, env `NCLOUD_TOOL_GROUPS`로
 * 선택적으로 로딩한다. 그룹별 register 클로저 안에서 base URL·특수 클라이언트를 캡슐화하고,
 * 클라이언트는 base URL별로 memoize 해 켜진 그룹만 생성한다.
 *
 * 하위호환: `NCLOUD_TOOL_GROUPS` 미설정 시 전체 ON = 기존 index.ts 동작과 100% 동일.
 *
 * 설계: DESIGN_modularization-and-response.md §2
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { defineTool } from "./_tool.js";
import { NcloudClient } from "../client/ncloud-client.js";
import {
  defaultGateway,
  endpoint,
  isServiceAvailable,
  cloudFunctionsEndpoint,
  hasStorageEndpoints,
  OBJECT_STORAGE_ENDPOINTS,
  NCLOUD_STORAGE_ENDPOINTS,
  ARCHIVE_STORAGE_ENDPOINTS,
  type Zone,
} from "../client/endpoints.js";
import { S3CompatibleClient } from "../client/s3-compatible-client.js";
import { SwiftCompatibleClient } from "../client/swift-compatible-client.js";
import {
  registerCommonTools,
  registerComputeServerTools,
  registerComputeStorageTools,
  registerComputePublicIpTools,
  registerComputeLoginKeyTools,
  registerComputeInitScriptTools,
  registerComputePlacementTools,
  registerVpcTools,
  registerAcgTools,
  registerNetworkAclTools,
  registerNatGatewayTools,
  registerRouteTableTools,
  registerVpcPeeringTools,
  registerTransitVpcTools,
  registerEndpointRouteTableTools,
  registerNetworkInterfaceTools,
  registerLoadBalancerTools,
  registerTargetGroupTools,
  registerAutoScalingTools,
  registerDatabaseMysqlTools,
  registerDatabasePostgresqlTools,
  registerDatabaseMssqlTools,
  registerDatabaseMongodbTools,
  registerDatabaseCacheTools,
  registerDatabaseServerlessTools,
  registerStorageObjectTools,
  registerStorageNcloudTools,
  registerContainersNksTools,
  registerContainersRegistryTools,
  registerActivityTracerTools,
  registerStorageNasTools,
  registerLogAnalyticsTools,
  registerCertificateManagerTools,
  registerSecurityMonitoringTools,
  registerCloudInsightTools,
  registerCloudInsightRuleTools,
  registerCloudInsightPluginTools,
  registerCloudInsightMetricExportTools,
  registerCloudInsightIntegrationTools,
  registerSourceCommitTools,
  registerSourceBuildTools,
  registerSourceDeployTools,
  registerSourcePipelineTools,
  registerGlobalEdgeTools,
  registerCdnPlusTools,
  registerVodStationTools,
  registerLiveStationTools,
  registerSubAccountTools,
  registerApiGatewayTools,
  registerSensTools,
  registerSensMailTools,
  registerSensBrandMessageTools,
  registerOutboundMailerTools,
  registerSearchEngineServiceTools,
  registerCloudHadoopTools,
  registerCloudDataStreamingTools,
  registerDataStreamTools,
  registerCloudFunctionsTools,
  registerResourceManagerTools,
  registerGlobalDnsTools,
  registerGlobalDnsV2Tools,
  registerSsoTools,
  registerSubAccountV2Tools,
  registerGlobalTrafficManagerTools,
  registerStorageArchiveTools,
  registerDataCatalogTools,
  registerDataForestTools,
  registerCloudAdvisorTools,
  registerWmsTools,
  registerStsTools,
  registerSecretManagerTools,
  registerMultiDrmTools,
  registerDataFlowTools,
  registerDataQueryTools,
  registerDatafenceTools,
  registerDataBoxTools,
  registerPrivateCaTools,
  registerKmsTools,
  registerBillingTools,
} from "./index.js";

// 기본 base URL 은 존(민간/공공)별로 다르다 — `makeClientFactory` 가 `client/endpoints.ts` 의
// `defaultGateway(zone, env)` 로 결정한다(`NCLOUD_API_URL` override 유지).
// ⚠️ 존 통합 진행 중: 아래 그룹 클로저의 리터럴 `https://*.apigw.ntruss.com` 은 아직 민간존 고정이며
// 그룹별 통합 단계에서 `endpoint(<service>, ctx.zone)` 로 교체한다(docs/zone-unification-plan.md).

/**
 * 동적 로딩의 기본 그룹 세트(common은 always 라 제외).
 * - `NCLOUD_TOOL_GROUPS=dynamic` 옵트인 키워드가 켜는 핵심 IaaS 그룹 (v1.4.0)
 * - v2.0.0에서 "미설정 기본값"으로 전환 예정
 * Phase 0-2 실측(2026-06-14): common+compute+network+database = 367 tools / ~65k tokens
 * (전체 1,035 tools / ~177k tokens 대비 63% 절감). DESIGN_long-term-dynamic-groups.md §2.2 부록.
 */
export const DEFAULT_GROUP_KEYS = ["compute", "network", "database"];

/**
 * base URL별로 memoize 된 NcloudClient 팩토리.
 * 호출 시 해당 base URL 클라이언트를 반환하고, 리전 변경을 캐시된 전 클라이언트에 전파한다.
 */
export interface ClientFactory {
  /** base URL별 NcloudClient 반환. 인자 생략 시 기본 base URL. */
  (baseUrl?: string): NcloudClient;
  /** 캐시된 전 클라이언트 + 이후 신규 생성분에 리전을 적용. */
  setRegionAll(regionCode: string): void;
  /** 팩토리가 보관 중인 현재 리전(단일 소스). */
  getRegionCode(): string;
  /** 이 서버 프로세스가 묶인 존(민간 `public` / 공공 `gov`). 시작 시 고정, 런타임 변경 불가. */
  getZone(): Zone;
}

export interface RegisterCtx {
  server: McpServer;
  client: ClientFactory;
  regionCode: string;
  /** 존 — 그룹 클로저는 이 값으로 `endpoint(service, zone)` 를 고르고, 미제공 서비스는 등록을 건너뛴다. */
  zone: Zone;
  creds: { accessKey: string; secretKey: string };
  env: NodeJS.ProcessEnv;
}

export interface ToolGroup {
  key: string;
  title: string;
  /** common 처럼 그룹 선택과 무관하게 항상 등록. */
  always?: boolean;
  /**
   * 이 그룹을 제공하는 존. 미설정 = 전 존. 새 존(예: 금융존)은 그룹별로 공식 가이드 대조가 끝난 뒤에만 여기에 추가한다 —
   * 대조 전 존에서는 시작 시 등록도, 런타임 enable 도, 카탈로그 노출도 되지 않는다.
   */
  zones?: readonly Zone[];
  register: (ctx: RegisterCtx) => void;
}

/** 그룹이 해당 존을 제공하는지(미설정 = 전 존). */
export function groupSupportsZone(group: ToolGroup, zone: Zone): boolean {
  return group.zones === undefined || group.zones.includes(zone);
}

/** 금융존 가이드 대조가 아직 끝나지 않은 그룹에 붙이는 존 제한(민간·공공존만). 그룹별 검증 완료 시 제거한다. */
const PUBLIC_GOV: readonly Zone[] = ["pub", "gov"];

/**
 * creds + regionCode(+ zone) 로 base URL별 memoized NcloudClient 팩토리를 만든다.
 * 인자 생략 시 base URL 은 존의 기본 게이트웨이(`NCLOUD_API_URL` 이 있으면 그것).
 */
export function makeClientFactory(
  creds: { accessKey: string; secretKey: string },
  regionCode: string,
  zone: Zone = "pub",
  env: NodeJS.ProcessEnv = process.env
): ClientFactory {
  const cache = new Map<string, NcloudClient>();
  // 단일 소스로 보관 — 신규 클라이언트도 이 값으로 생성한다(생성 시점 초기 리전 고정 잠복 버그 해결).
  let currentRegion = regionCode;
  const defaultBaseUrl = defaultGateway(zone, env);

  const factory = ((baseUrl = defaultBaseUrl) => {
    let c = cache.get(baseUrl);
    if (!c) {
      c = new NcloudClient({ ...creds, baseUrl, regionCode: currentRegion });
      cache.set(baseUrl, c);
    }
    return c;
  }) as ClientFactory;

  factory.setRegionAll = (code: string) => {
    currentRegion = code;
    for (const c of cache.values()) c.setRegionCode(code);
  };
  factory.getRegionCode = () => currentRegion;
  factory.getZone = () => zone;

  return factory;
}

/**
 * 이름이 바뀐/분해된 옛 그룹 key → 안내 메시지.
 * 자동 매핑은 하지 않고(사용자 풀 사실상 0, 기능 도입 직후 안정화 단계),
 * 옛 key를 만나면 새 key를 알려주고 무시한다.
 */
const MOVED_GROUP_KEYS: Record<string, string> = {
  integration: "'application'으로 이름이 바뀌었습니다. 'application'을 사용하세요.",
  global: "'cdn'(Global Edge)과 'network'(Global DNS/Traffic Manager)로 나뉘었습니다. 'cdn' 또는 'network'를 사용하세요.",
};

export const TOOL_GROUPS: ToolGroup[] = [
  {
    key: "common",
    title: "Common (Region/Zone)",
    always: true,
    register: ({ server, client }) => {
      registerCommonTools(server, client);
    },
  },
  {
    key: "compute",
    title: "Compute (Server, Storage, Public IP, Auto Scaling, Cloud Functions)",
    register: ({ server, client, regionCode, zone }) => {
      // Server(VPC)·Auto Scaling 은 세 존 모두 기본 게이트웨이 + 같은 경로다.
      //   민간존 https://api.ncloud-docs.com/docs/compute-vserver · 공공존 https://api-gov.ncloud-docs.com/docs/compute-vserver
      //   금융존 https://api-fin.ncloud-docs.com/docs/compute-vserver (fin-ncloud.apigw.fin-ntruss.com/vserver/v2)
      // 금융존 가이드에 없는 오퍼레이션(2026-09-30, 404 확인): Fabric Cluster 전부.
      //   스냅샷 생성·삭제·상세·블록 스토리지 반납 보호는 2026-10-02 재확인 결과 금융존 가이드에 있다(슬러그만 `compute-vserve-snapshot-*`,
      //   `setblockstoragereturnprotection` 으로 불규칙) → 세 존 모두 등록.
      const fin = zone === "fin";
      const c = client();
      registerComputeServerTools(server, c, { zone });
      registerComputeStorageTools(server, c);
      registerComputePublicIpTools(server, c);
      registerComputeLoginKeyTools(server, c);
      registerComputeInitScriptTools(server, c, { zone });
      registerComputePlacementTools(server, c, { fabricCluster: !fin });
      registerAutoScalingTools(server, c, { zone });

      // Cloud Functions: 민간존 리전별 호스트 + API v2.1 / 공공존 단일 호스트 + API v2.0(Classic 전용) /
      //   금융존 단일 호스트 + API v2.1(VPC 전용, platform 쿼리 없음).
      if (isServiceAvailable("cloudfunctions", zone)) {
        registerCloudFunctionsTools(server, client(cloudFunctionsEndpoint(zone, regionCode)), {
          apiVersion: zone === "gov" ? "2.0" : "2.1",
          ...(fin ? { platforms: ["vpc"] as const, sendPlatformQuery: false } : {}),
        });
      }
    },
  },
  {
    key: "network",
    title: "Network (VPC, ACG, LB, Target Group, Global DNS, Traffic Manager)",
    register: ({ server, client, zone }) => {
      // VPC·ACG·NACL·NAT·Route Table·Peering·NIC·LB·Target Group: 세 존 모두 기본 게이트웨이 + 같은 경로.
      //   민간존 https://api.ncloud-docs.com/docs/networking-vpc · 공공존 https://api-gov.ncloud-docs.com/docs/networking-vpc
      //   · 금융존 https://api-fin.ncloud-docs.com/docs/networking-vpc (vloadbalancer 도 동일, 오퍼레이션 47/27 동일).
      //   공공존 LB 에만 리스너 인증서(SNI) 오퍼레이션 3종이 없다(금융존은 있음).
      // Global DNS: 세 존 제공. Global Traffic Manager: 금융존 미제공(api-fin 404) → endpoint() undefined 면 미등록.
      const c = client();
      // Transit VPC(2026-11-24 릴리스): createVpc vpcTypeCode·Subnet SFC + Transit VPC Connect 6 ·
      //   Service Function Chain 6 · Endpoint Route Table 12.
      //   민간존: https://api.ncloud-docs.com/docs/api-releasenote-20261124 + 상세 가이드.
      //   금융존: https://api-fin.ncloud-docs.com/docs/api-releasenote-20261124 에 같은 오퍼레이션·파라미터로 공지
      //     (2026-11-25 기준 상세 페이지는 아직 404, createVpc/createSubnet 페이지에도 미반영 — 릴리스 노트 근거로 등록).
      //   공공존: 릴리스 노트·가이드 모두 없음 → 미등록.
      const transitVpc = zone === "pub" || zone === "fin";
      registerVpcTools(server, c, { transitVpc });
      if (transitVpc) {
        registerTransitVpcTools(server, c);
        registerEndpointRouteTableTools(server, c);
      }
      registerAcgTools(server, c);
      registerNetworkAclTools(server, c);
      registerNatGatewayTools(server, c);
      registerRouteTableTools(server, c, { transitVpc });
      registerVpcPeeringTools(server, c);
      registerNetworkInterfaceTools(server, c);
      registerLoadBalancerTools(server, c, { listenerCertificates: zone !== "gov" });
      registerTargetGroupTools(server, c);
      // Global DNS / GTM: 전용 호스트, 두 존 규칙형 서브도메인, 오퍼레이션 목록 동일
      //   (networking-globaldns-* / globaltrafficmanager-* 페이지 대조, 2026-09-30).
      //   공공존은 2026-10-22 Global DNS API v2(/dns/v2) 로 교체 — 같은 도구 이름을 재사용하므로 v1 과 함께 등록하지 않는다.
      if (zone === "gov") registerGlobalDnsV2Tools(server, client(endpoint("globaldns", zone)));
      else registerGlobalDnsTools(server, client(endpoint("globaldns", zone)));
      const gtm = endpoint("globaltrafficmanager", zone);
      if (gtm) registerGlobalTrafficManagerTools(server, client(gtm));
    },
  },
  {
    key: "database",
    title: "Database (MySQL, PostgreSQL, MSSQL, MongoDB, Cache, Serverless)",
    register: ({ server, client, zone }) => {
      // MySQL/PostgreSQL/MSSQL/MongoDB/Cache: 세 존 모두 기본 게이트웨이 + 같은 경로(database-v* 개요 페이지, 2026-09-30 대조;
      //   금융존 fin-ncloud.apigw.fin-ntruss.com, 오퍼레이션 목록 동일 — 차이는 metric 문서 페이지뿐).
      //   공공존 Cache 에만 사용자(ACL) 4종(get/add/change/deleteCloudCacheUserList)이 있다.
      //   Serverless 는 민간존 전용(api-gov·api-fin 모두 404).
      const c = client();
      registerDatabaseMysqlTools(server, c);
      registerDatabasePostgresqlTools(server, c);
      registerDatabaseMssqlTools(server, c);
      registerDatabaseMongodbTools(server, c);
      registerDatabaseCacheTools(server, c, { userList: zone === "gov", zone });
      // Cloud DB Serverless(2026-09-17 신규): 표준 REST, 별도 base URL. 2026-09-21 실측 "sub account is not supported yet"(403)
      //   → 2026-11-24 릴리스로 Sub Account 지원, 2026-11-25 Sub Account 키로 조회 200 확인.
      //   공공존 미제공(api-gov 에 pub-clouddb-serverless-* 페이지 없음) → endpoint() 가 undefined 면 등록하지 않는다.
      const serverless = endpoint("clouddbServerless", zone);
      if (serverless) registerDatabaseServerlessTools(server, client(serverless));
    },
  },
  {
    key: "storage",
    title: "Storage (Object, Ncloud, NAS, Archive)",
    register: ({ server, client, creds, regionCode, env, zone }) => {
      // 존에 엔드포인트 표가 없는 S3/Swift 서비스는 등록하지 않는다(표가 비면 클라이언트가 오류를 내므로 사전 차단).
      //   금융존(2026-09-30): Object Storage kr.object.fin-ncloudstorage.com(fin-standard)·NAS(기본 게이트웨이)만 제공,
      //   Ncloud Storage·Archive Storage 는 가이드 없음(404).
      const hasObject = hasStorageEndpoints(OBJECT_STORAGE_ENDPOINTS, zone);
      const hasNcloud = hasStorageEndpoints(NCLOUD_STORAGE_ENDPOINTS, zone);
      const hasArchive = hasStorageEndpoints(ARCHIVE_STORAGE_ENDPOINTS, zone);
      // 스토리지는 존 분기가 **클라이언트 레벨**이다 — 호스트·서명 리전 표는 client/endpoints.ts
      // (OBJECT_STORAGE_ENDPOINTS / NCLOUD_STORAGE_ENDPOINTS / ARCHIVE_STORAGE_ENDPOINTS, 두 존 공식 문서 대조본).
      //   공공존: Object Storage kr(gov-standard)/krs(gov2-standard).object.gov-ncloudstorage.com,
      //          Ncloud Storage {bucket}.kr.gov-ncloudstorage.com(2026 출시, api-gov storage-ncloudstorage 확인),
      //          Archive kr.archive.gov-ncloudstorage.com. NAS(vnas)는 기본 게이트웨이.
      const s3Client = new S3CompatibleClient({
        ...creds,
        regionCode,
        storageType: "object",
        zone,
        // 금융존 기본은 Private 호스트(VPC 내부 전용) — 금융존 밖에서는 공개 호스트로 덮어쓴다(E-07).
        endpointHost: env.NCLOUD_OBJECT_STORAGE_ENDPOINT,
      });
      // Ncloud Storage 는 공식 문서대로 virtual-hosted 주소(`{bucket}.kr.ncloudstorage.com`)가
      // 기본. 2026-08 라이브 검증까지 동작했던 path 방식이 필요하면 env 로 되돌릴 수 있다.
      const ncloudStorageClient = new S3CompatibleClient({
        ...creds,
        regionCode,
        storageType: "ncloud",
        addressing: env.NCLOUD_STORAGE_ADDRESSING === "path" ? "path" : undefined,
        zone,
      });
      if (hasObject) registerStorageObjectTools(server, s3Client);
      // Ncloud Storage 조건부 요청·버킷 소유자 확인(2026-11-24)은 민간존 가이드에만 있다(공공존 페이지는 2026-10-22 판).
      if (hasNcloud) registerStorageNcloudTools(server, ncloudStorageClient, { conditional: zone === "pub" });
      registerStorageNasTools(server, client());

      // Archive Storage는 NCLOUD_ARCHIVE_PROJECT_ID/DOMAIN_ID 가 있을 때만 (Swift 클라이언트)
      const archiveProjectId = env.NCLOUD_ARCHIVE_PROJECT_ID;
      const archiveDomainId = env.NCLOUD_ARCHIVE_DOMAIN_ID;
      if (hasArchive && archiveProjectId && archiveDomainId) {
        const swiftClient = new SwiftCompatibleClient({
          ...creds,
          projectId: archiveProjectId,
          domainId: archiveDomainId,
          regionCode,
          zone,
        });
        registerStorageArchiveTools(server, swiftClient);
      }
    },
  },
  {
    key: "containers",
    title: "Containers (NKS, Container Registry)",
    register: ({ server, client, zone }) => {
      // NKS: 호스트 규칙형(nks.apigw.*), 경로 접두는 존·리전별(nksPathPrefix — 금융존은 /nks/v2).
      //   kubeconfig 재발급은 민간존 가이드에만, Add-on Manager 는 민간·공공존 가이드에만 있다(금융존 404, 2026-09-30).
      // NCR: 호스트 불규칙(공공존 gov-ncr.apigw.gov-ntruss.com), 경로 접두 존·리전별(ncrPathPrefix).
      registerContainersNksTools(server, client(endpoint("nks", zone)), {
        zone,
        resetKubeconfig: zone === "pub",
        addons: zone !== "fin",
      });
      registerContainersRegistryTools(server, client(endpoint("ncr", zone)), { zone });
    },
  },
  {
    key: "monitoring",
    title: "Monitoring (Cloud Insight, Log Analytics)",
    register: ({ server, client, zone }) => {
      // 세 존 모두 cw.apigw.* / cloudloganalytics.apigw.* 호스트 + 동일 경로 (management-cloudinsight / analytics-cloudloganalytics 개요, 2026-09-30 대조).
      // Cloud Insight v2(cloudinsight.apigw.*/api/v2, GetAggregatedMetrics)는 미사용 — v1(cw.apigw.*) 기준.
      // 금융존: Metric Export 6종은 금융존 가이드에만 문서화(민간·공공존 404); Log Analytics 는 vpc 플랫폼만, 수집 해제 도구는 금융존 전용.
      registerLogAnalyticsTools(server, client(endpoint("cloudLogAnalytics", zone)), { zone });
      const cw = client(endpoint("cloudInsight", zone));
      registerCloudInsightTools(server, cw);
      registerCloudInsightRuleTools(server, cw);
      registerCloudInsightPluginTools(server, cw);
      registerCloudInsightIntegrationTools(server, cw);
      if (zone === "fin") registerCloudInsightMetricExportTools(server, cw);
    },
  },
  {
    key: "governance",
    title: "Management & Governance (Activity Tracer, Cloud Advisor, Resource Manager, Sub Account, SSO, WMS)",
    register: ({ server, client, zone }) => {
      // Activity Tracer·Resource Manager·Sub Account·WMS: 세 존 모두 <svc>.apigw.* 호스트, 경로 동일
      //   (management-cloudactivitytracer / -resourcemanager / -subaccount / -wms 개요, 2026-09-30 대조).
      //   금융존 Sub Account 는 Trust Anchor/Profile/CRL/Subject·Access Rule·Credential 페이지가 없으나 이 서버는 해당 op 를 구현하지 않는다.
      // Cloud Advisor 는 민간존 전용(api-gov·api-fin 에 management-cloud-advisor-* 페이지 없음) → endpoint() undefined 면 미등록.
      registerActivityTracerTools(server, client(endpoint("activityTracer", zone)));
      const advisor = endpoint("cloudAdvisor", zone);
      if (advisor) registerCloudAdvisorTools(server, client(advisor));
      registerResourceManagerTools(server, client(endpoint("resourceManager", zone)));
      // 공공존은 2026-10-22 Sub Account API v2(/api/v2) 로 교체 — v1 도구 이름 28개를 재사용하므로 v1 과 함께 등록하지 않는다.
      if (zone === "gov") registerSubAccountV2Tools(server, client(endpoint("subAccount", zone)));
      else registerSubAccountTools(server, client(endpoint("subAccount", zone)));
      registerWmsTools(server, client(endpoint("wms", zone)));
      // Ncloud Single Sign-On v2: 공공존 전용(2026-10-22 신규) → endpoint() undefined 면 미등록.
      const sso = endpoint("sso", zone);
      if (sso) registerSsoTools(server, client(sso));
      // STS 호출자 식별(세 존, sts.apigw.*) — 메인/서브 계정 구분용 (가이드 슬러그 get-caller-identity).
      registerStsTools(server, client(endpoint("sts", zone)));
    },
  },
  {
    key: "devtools",
    title: "DevTools (SourceCommit, SourceBuild, SourceDeploy, SourcePipeline)",
    register: ({ server, client, zone }) => {
      // 세 존 오퍼레이션 목록 동일(devtools-* 81 페이지, 2026-09-30 대조), 경로 동일.
      // SourceDeploy·SourcePipeline 은 민간·공공존에 Classic/VPC 호스트가 따로 있고 이 서버는 VPC(`vpcsource*`)를 쓴다;
      //   금융존은 `sourcedeploy.apigw.fin-ntruss.com` 단일 호스트(SERVICE_ENDPOINTS 참고).
      registerSourceCommitTools(server, client(endpoint("sourceCommit", zone)));
      registerSourceBuildTools(server, client(endpoint("sourceBuild", zone)));
      registerSourceDeployTools(server, client(endpoint("sourceDeploy", zone)));
      registerSourcePipelineTools(server, client(endpoint("sourcePipeline", zone)));
    },
  },
  {
    key: "analytics",
    title: "Analytics (SES, Hadoop, CDSS, Data Stream/Catalog/Forest/Flow/Query, Datafence, Data Box)",
    register: ({ server, client, zone }) => {
      // SES·CDSS: 호스트는 SERVICE_ENDPOINTS(금융존은 fin-vpcsearchengine / fin-clouddatastreamingservice 불규칙형),
      //   경로 접두 존·리전별(sesPathPrefix/cdssPathPrefix — 금융존 FKR 은 /api/v2, /api/v1), 민간존 전용 KVM/G3 오퍼레이션은 gov·fin 미등록.
      // Cloud Hadoop: 기본 게이트웨이(/vhadoop/v2) 세 존 동일 (fin analytics-cloudhadoop-* 28 op = 이 서버의 28 op, 2026-09-30).
      // Data Stream/Catalog/Forest/Flow/Query: 민간존 전용(api-gov·api-fin 개요 페이지 404, 2026-09-30) → endpoint() undefined 면 미등록.
      registerSearchEngineServiceTools(server, client(endpoint("searchEngine", zone)), { zone });
      registerCloudHadoopTools(server, client());
      registerCloudDataStreamingTools(server, client(endpoint("dataStreaming", zone)), { zone });
      const dataStream = endpoint("dataStream", zone);
      const dataStreamProduce = endpoint("dataStreamProduce", zone);
      if (dataStream && dataStreamProduce) registerDataStreamTools(server, client(dataStream), client(dataStreamProduce));
      const dataCatalog = endpoint("dataCatalog", zone);
      if (dataCatalog) registerDataCatalogTools(server, client(dataCatalog));
      const dataForest = endpoint("dataForest", zone);
      if (dataForest) registerDataForestTools(server, client(dataForest));
      const dataFlow = endpoint("dataFlow", zone);
      if (dataFlow) registerDataFlowTools(server, client(dataFlow));
      const dataQuery = endpoint("dataQuery", zone);
      if (dataQuery) registerDataQueryTools(server, client(dataQuery));
      // Datafence / Cloud Data Box: 민간존 전용(datafence-overview, data-box-overview — 가이드 슬러그가 접두 없는 get-datafence 등, 2026-10-02 대조).
      const datafence = endpoint("datafence", zone);
      if (datafence) registerDatafenceTools(server, client(datafence));
      const databox = endpoint("databox", zone);
      if (databox) registerDataBoxTools(server, client(databox));
    },
  },
  {
    key: "media",
    title: "Media (VOD Station, Live Station, Multi DRM)",
    register: ({ server, client, zone }) => {
      // VOD Station: 공공존 호스트 불규칙(`vod-station.apigw.gov-ntruss.com`), 금융존 `vodstation.apigw.fin-ntruss.com`(vodstation 개요 2026-09-30).
      //   채널 수정(channel-update)은 민간존·금융존 가이드에 있고 공공존에는 없다.
      // Live Station: 민간존·금융존(api-gov media-livestation 404). 금융존은 같은 호스트에 경로 접두 /api/fin-v2 (liveStationPathPrefix).
      // Image Optimizer: 세 존 API 가이드 어디에도 없고(2026-10-02 재확인) 민간존 라이브에서도 전 경로 404 → 2.0.0 에서 제거.
      // One Click Multi DRM: 민간·공공존 제공(multi-drm.apigw.*), 금융존 인덱스에 없음(2026-09-30) → 미등록. 정책 복제만 민간존 전용.
      registerVodStationTools(server, client(endpoint("vodStation", zone)), { zone });
      const liveStation = endpoint("liveStation", zone);
      if (liveStation) registerLiveStationTools(server, client(liveStation), { zone });
      const multiDrm = endpoint("multiDrm", zone);
      if (multiDrm) registerMultiDrmTools(server, client(multiDrm), { zone });
    },
  },
  {
    key: "cdn",
    title: "Content Delivery (Global Edge; CDN+ in the Financial zone)",
    register: ({ server, client, zone }) => {
      // Global Edge: 민간·공공존 규칙형 호스트(edge-overview / edge-*, 2026-09-30·10-02 대조). 금융존 가이드에는 없다(edge-overview 404).
      // CDN+ / Global CDN: 민간존은 종료(fade-out)됐고 공공존은 2026-12-31 종료 예정이라 두 존에는 등록하지 않는다.
      //   금융존은 Global Edge 없이 CDN+ 5 op 만 제공되고 종료 공지가 없다(api-fin cdnplus 개요, 2026-10-02) → 금융존에만 CDN+ 등록.
      if (zone === "fin") registerCdnPlusTools(server, client());
      else registerGlobalEdgeTools(server, client(endpoint("globalEdge", zone)));
    },
  },
  {
    key: "security",
    title: "Security (Certificate Manager, Private CA, KMS, Security Monitoring, Secret Manager)",
    register: ({ server, client, zone, regionCode }) => {
      // Certificate Manager: 규칙형 호스트(세 존). 공공존 가이드는 v1 4종(목록·외부등록·삭제·**사설 발급 issuePrivate**) — 사설 발급은 gov 에만,
      //   금융존은 3종(목록·외부등록·삭제, security-certificatemanager-* 2026-09-30).
      // Private CA: 공공존 호스트 불규칙(privateca.apigw.gov-ntruss.com), 오퍼레이션 21종 동일 — 개요(security-privateca) 표의
      //   14종 + 별도 슬러그 7종(get-crl-config/update-crl-config/get-sub-csr/rotate-crl/sign-end-csr/sign-sub-csr/trim-ca; 2026-10-02 두 존 대조).
      //   금융존 미제공(상품 없음) → endpoint() undefined 면 미등록.
      // KMS: 민간·공공존은 2.0(ocapi.*, security-kms2-*). 금융존은 v1 게이트웨이(kms.apigw.fin-ntruss.com) 암·복호화 6종만(security-kms.ts).
      // Security Monitoring: 민간·공공존 규칙형, 금융존 미제공.
      // Certificate Manager 2.0(ncloud_cm2_*, /api/v2)은 민간존 가이드에만 있다(공공·금융은 1.0 op 뿐). 2026-10-02 에는 서브 계정 키를
      //   빈 403 으로 거부했으나 2026-11-25 서브 계정 키로 조회 200 확인 → 403 이면 권한 정책 안내에 STS 호출자 식별을 붙인다.
      registerCertificateManagerTools(server, client(endpoint("certificateManager", zone)), {
        issuePrivate: zone === "gov",
        v2: zone === "pub",
        stsClient: client(endpoint("sts", zone)),
      });
      // Secret Manager: 민간존 전용(secretmanager-api-overview). 전역 키 시크릿은 apigw 호스트, 리전 격리 키 시크릿은 ocapi 호스트(+/secretmanager 접두,
      //   모듈이 붙임). 격리 키 호스트는 등록 시점 리전으로 고른다(KR→ocapi-kr, JPN→ocapi-jp; 런타임 set_region 은 반영되지 않음).
      const secretManager = endpoint("secretManager", zone);
      if (secretManager) {
        const regionalHost = endpoint(regionCode === "JPN" ? "secretManagerRegionalJpn" : "secretManagerRegionalKr", zone) ?? "https://ocapi-kr.ncloud.com";
        registerSecretManagerTools(server, { global: client(secretManager), regional: client(regionalHost) });
      }
      const privateCa = endpoint("privateCa", zone);
      if (privateCa) registerPrivateCaTools(server, client(privateCa));
      registerKmsTools(server, client(endpoint("kms", zone)), { zone });
      const securityMonitoring = endpoint("securityMonitoring", zone);
      if (securityMonitoring) registerSecurityMonitoringTools(server, client(securityMonitoring));
    },
  },
  {
    key: "application",
    title: "Application (API Gateway, SENS: SMS/Alim Talk/Brand Message/Mail, Cloud Outbound Mailer)",
    register: ({ server, client, zone }) => {
      // 세 서비스 모두 세 존 규칙형 호스트(2026-09-30 세 존 개요 대조; API Gateway 133 op·Mailer 25 op 동일).
      // 민간존: 2026-09-17 Cloud Outbound Mailer → SENS 흡수. 메일은 SENS /mail/v2, 레거시 Mailer API 는 이관 프로젝트 한정 '27-12까지.
      // 공공존·금융존: SENS(Project/SMS/알림톡/브랜드메시지, 메일 채널 없음 — sens-* 30 페이지 동일)와 Cloud Outbound Mailer 가 별개 서비스 —
      //         SENS 메일 도구는 미등록, Mailer 는 발송·조회 5종까지 포함한 정식 서비스로 등록.
      registerApiGatewayTools(server, client(endpoint("apiGateway", zone)));
      const sens = client(endpoint("sens", zone));
      registerSensTools(server, sens);
      registerSensBrandMessageTools(server, sens);
      registerSensMailTools(server, sens, { zone });
      registerOutboundMailerTools(server, client(endpoint("outboundMailer", zone)), { zone });
    },
  },
  {
    key: "billing",
    title: "Billing (List Price, Cost and Usage, Discount)",
    register: ({ server, client, zone }) => {
      // 민간·공공존 규칙형 호스트(billingapi.apigw.*), 금융존은 billingapi.apigw-pub.fin-ntruss.com — 경로 /billing/v1, 오퍼레이션 20종 세 존 동일
      //   (platform-listprice / costandusage / discount 개요, 2026-09-30 대조).
      registerBillingTools(server, client(endpoint("billing", zone)), { zone });
    },
  },
];

/**
 * env 파싱 결과 — "시작 시 ON 집합"과 "동적 enable 가능 범위"를 분리해 담는다.
 * DESIGN_long-term-dynamic-groups.md §2.3·§2.4.
 */
export interface GroupPlan {
  /** 시작 시 등록할 그룹(always 포함). */
  startup: ToolGroup[];
  /** 시작 시 ON 인 그룹 key 집합(always 포함). */
  startupKeys: Set<string>;
  /** `-key`로 운영자가 명시 제외한 그룹 — 동적 enable 도 거부(보안 경계). */
  blocked: Set<string>;
  /** 런타임 확장(메타 도구) 허용 여부 — `dynamic` 키워드가 있을 때만 true. */
  expandable: boolean;
}

/**
 * `NCLOUD_TOOL_GROUPS` env 값을 파싱해 그룹 플랜을 만든다.
 *
 * - 미설정/빈 값 → 전체 ON (기존 동작과 동일, 잠금)
 * - `dynamic` → 기본 세트(§2.2, common + DEFAULT_GROUP_KEYS)만 ON + **런타임 확장 허용**
 * - `compute,network,billing` → 해당 그룹 + always(common), **잠금(확장 불가)**
 * - `all,-billing` → 전부 켜되 billing 제외, **billing 은 동적 enable 도 차단**
 *
 * 런타임 확장(메타 도구)은 **`dynamic` 키워드가 있을 때만** 켜진다. 명시 리스트·`all`·미설정은
 * "딱 이것만"을 의미하는 잠금 상태 — LLM 이 스스로 도구 표면을 넓힐 수 없다.
 * 알 수 없는/옛 key 는 stderr 경고만 출력하고 무시한다.
 */
export function planGroups(raw: string | undefined): GroupPlan {
  const known = new Set(TOOL_GROUPS.map((g) => g.key));
  const tokens = (raw ?? "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  // 미설정 → 전체 ON (잠금)
  if (tokens.length === 0) {
    const startupKeys = new Set(known);
    return { startup: TOOL_GROUPS, startupKeys, blocked: new Set(), expandable: false };
  }

  let startAll = false;
  let expandable = false;
  const selected = new Set<string>();
  const blocked = new Set<string>();

  for (const token of tokens) {
    if (token === "all") {
      startAll = true;
      continue;
    }
    if (token === "dynamic") {
      // "확장 허용 모드" + 핵심 세트 주입을 겸한다.
      expandable = true;
      for (const k of DEFAULT_GROUP_KEYS) selected.add(k);
      continue;
    }
    const isExclude = token.startsWith("-");
    const key = isExclude ? token.slice(1) : token;
    if (MOVED_GROUP_KEYS[key]) {
      console.error(`Warning: 그룹 key '${key}'는 ${MOVED_GROUP_KEYS[key]} (이번 요청에서는 무시됨)`);
      continue;
    }
    if (!known.has(key)) {
      console.error(`Warning: 알 수 없는 NCLOUD_TOOL_GROUPS 그룹 "${key}" — 무시합니다.`);
      continue;
    }
    if (isExclude) {
      blocked.add(key);
      selected.delete(key);
    } else {
      selected.add(key);
    }
  }

  const startupKeys = new Set<string>(startAll ? known : selected);
  for (const b of blocked) startupKeys.delete(b);
  for (const g of TOOL_GROUPS) if (g.always) startupKeys.add(g.key);

  return {
    startup: TOOL_GROUPS.filter((g) => startupKeys.has(g.key)),
    startupKeys,
    blocked,
    expandable,
  };
}

/**
 * 하위호환 래퍼 — 시작 시 등록할 그룹만 반환한다.
 * 기존 호출부(index.ts 초기 버전·dump/measure 스크립트·테스트)와 동일 시그니처 유지.
 */
export function resolveGroups(raw: string | undefined): ToolGroup[] {
  return planGroups(raw).startup;
}

/** 선택된 그룹을 순회하며 도구를 등록한다. */
export function registerGroups(ctx: RegisterCtx, groups: ToolGroup[]): void {
  for (const group of groups) {
    if (!groupSupportsZone(group, ctx.zone)) continue;
    group.register(ctx);
  }
}

/** ncloud_enable_tool_group 한 번의 결과(throw 금지 — 항상 정상 응답으로 안내). */
export interface EnableOutcome {
  status: "enabled" | "already-enabled" | "blocked" | "unknown" | "moved";
  group: string;
  message: string;
  /** 이번 enable 로 새로 등록된 도구 수. */
  registeredToolCount?: number;
  /** 대표 도구 예시(최대 5개). */
  sampleTools?: string[];
  /** unknown/moved 시 안내할 동적 enable 가능 그룹 목록. */
  availableGroups?: string[];
  /** list_changed 미지원 클라이언트용 폴백 안내(§2.5). */
  fallbackHint?: string;
}

/**
 * 세션 동안의 그룹 ON/OFF 상태를 보관하고, 런타임에 그룹을 lazy 등록한다.
 *
 * - `start()`: 시작 시 ON 그룹 등록 + (동적 enable 가능 시) 메타 도구 등록.
 * - `enable(key)`: 그룹 register 클로저를 그대로 실행(현 레지스트리 구조 무변경).
 *   connect 이후 등록이므로 SDK 가 tools/list_changed 를 발송(통지 폭주는 서버 생성 시
 *   debouncedNotificationMethods 로 1회로 합침 — index.ts).
 */
export class GroupManager {
  private enabledKeys = new Set<string>();
  private countCache = new Map<string, number>();

  constructor(
    private ctx: RegisterCtx,
    public readonly plan: GroupPlan
  ) {}

  /** 시작 시 ON 그룹 등록 + (동적 enable 가능 시) 메타 도구 등록. */
  start(): void {
    for (const group of this.plan.startup) {
      if (!groupSupportsZone(group, this.ctx.zone)) continue; // 이 존에서 미제공(가이드 대조 전) 그룹
      group.register(this.ctx);
      this.enabledKeys.add(group.key);
    }
    if (this.plan.expandable && this.enableableKeys().length > 0) {
      registerMetaTools(this.ctx.server, this);
    }
  }

  /** 현재 ON 인 그룹 key (always 포함). */
  enabledGroupKeys(): string[] {
    return [...this.enabledKeys];
  }

  /** 동적으로 켤 수 있는 그룹 key (시작 ON·always·blocked 제외). */
  enableableKeys(): string[] {
    return TOOL_GROUPS.filter(
      (g) => !g.always && groupSupportsZone(g, this.ctx.zone) && !this.plan.startupKeys.has(g.key) && !this.plan.blocked.has(g.key)
    ).map((g) => g.key);
  }

  /** 그룹이 등록하는 도구 수를 가짜 서버에 dry-run 등록해 센다(API 호출 없음). */
  private toolCountOf(key: string): number {
    const cached = this.countCache.get(key);
    if (cached !== undefined) return cached;
    const group = TOOL_GROUPS.find((g) => g.key === key);
    if (!group) return 0;
    let n = 0;
    const fakeServer = {
      registerTool: () => {
        n++;
      },
      tool: () => {
        n++;
      },
    } as unknown as McpServer;
    group.register({ ...this.ctx, server: fakeServer });
    this.countCache.set(key, n);
    return n;
  }

  /** ncloud_list_tool_groups 응답 페이로드. */
  catalog() {
    const groups = TOOL_GROUPS.filter((g) => !g.always && groupSupportsZone(g, this.ctx.zone)).map((g) => {
      const blocked = this.plan.blocked.has(g.key);
      const enabled = this.enabledKeys.has(g.key);
      return {
        key: g.key,
        title: g.title,
        toolCount: this.toolCountOf(g.key),
        status: blocked ? "blocked" : enabled ? "enabled" : "available",
        ...(blocked
          ? { note: `Operator-disabled via NCLOUD_TOOL_GROUPS=...,-${g.key}; cannot be enabled at runtime.` }
          : {}),
      };
    });
    return {
      expandable: this.plan.expandable,
      enabledGroups: [...this.enabledKeys],
      groups,
      hint: "Call ncloud_enable_tool_group with a group key to load its tools into this session. " +
        "Group titles list services across all zones; services not offered in the current zone have no tools registered.",
    };
  }

  /** 그룹을 런타임에 활성화한다. 중복·미지원·차단·옛 key 는 모두 정상 응답으로 안내. */
  enable(rawKey: string): EnableOutcome {
    const key = (rawKey ?? "").trim().toLowerCase();

    // moved key (옛 이름) — unknown 과 분리해 새 이름을 안내(§2.4)
    if (MOVED_GROUP_KEYS[key]) {
      return {
        status: "moved",
        group: key,
        message: `Group '${key}' ${MOVED_GROUP_KEYS[key]}`,
        availableGroups: this.enableableKeys(),
      };
    }

    const group = TOOL_GROUPS.find((g) => g.key === key);
    if (!group) {
      return {
        status: "unknown",
        group: key,
        message: `No tool group named '${key}'. Choose one of the available groups.`,
        availableGroups: this.enableableKeys(),
      };
    }
    if (!groupSupportsZone(group, this.ctx.zone)) {
      return {
        status: "unknown",
        group: key,
        message: `Group '${key}' is not available in the '${this.ctx.zone}' zone of this server build.`,
        availableGroups: this.enableableKeys(),
      };
    }
    if (this.plan.blocked.has(key)) {
      return {
        status: "blocked",
        group: key,
        message: `Group '${key}' was explicitly disabled by the operator (NCLOUD_TOOL_GROUPS=...,-${key}) and cannot be enabled at runtime.`,
      };
    }
    if (group.always || this.enabledKeys.has(key)) {
      return {
        status: "already-enabled",
        group: key,
        message: `Group '${key}' is already enabled. No tools were added.`,
        registeredToolCount: 0,
      };
    }

    // 등록하며 도구 이름 수집 — server.registerTool 을 일시 래핑(SDK 내부 의존 없음).
    const names: string[] = [];
    const server = this.ctx.server as unknown as {
      registerTool: (name: string, config: unknown, cb: unknown) => unknown;
    };
    const orig = server.registerTool.bind(server);
    server.registerTool = (name, config, cb) => {
      names.push(name);
      return orig(name, config, cb);
    };
    try {
      group.register(this.ctx);
    } finally {
      server.registerTool = orig;
    }
    this.enabledKeys.add(key);
    this.countCache.set(key, names.length);

    return {
      status: "enabled",
      group: key,
      message: `Enabled group '${key}'. ${names.length} tools are now available in this session.`,
      registeredToolCount: names.length,
      sampleTools: pickSampleTools(names),
      fallbackHint: `If the new tools do not appear, restart your MCP client with NCLOUD_TOOL_GROUPS=all (or add '${key}' to your config).`,
    };
  }
}

/**
 * 등록된 도구 이름에서 서비스별로 고루 대표 예시를 뽑는다.
 * 그룹은 모듈을 고정 순서로 등록하므로 단순 `slice(0, N)`은 첫 모듈에 쏠린다
 * (예: governance → Activity Tracer만 보이고 Sub Account는 누락). `ncloud_<service>_...`
 * 의 service(두 번째 토큰)별로 버킷팅한 뒤 라운드로빈해 각 서비스가 최소 1개씩 보이게 한다.
 */
function pickSampleTools(names: string[], max = 8): string[] {
  const buckets = new Map<string, string[]>();
  for (const n of names) {
    const svc = n.split("_")[1] ?? n;
    let bucket = buckets.get(svc);
    if (!bucket) {
      bucket = [];
      buckets.set(svc, bucket);
    }
    bucket.push(n);
  }
  const lists = [...buckets.values()];
  const out: string[] = [];
  for (let i = 0; out.length < max; i++) {
    let progressed = false;
    for (const list of lists) {
      if (i < list.length) {
        out.push(list[i]);
        progressed = true;
        if (out.length >= max) break;
      }
    }
    if (!progressed) break;
  }
  return out;
}

/** enable 도구 description 에 내장할 그룹 카탈로그 문자열을 만든다(§2.1, 불변 조건 2). */
function buildEnableCatalogText(): string {
  return TOOL_GROUPS.filter((g) => !g.always)
    .map((g) => {
      const m = g.title.match(/\(([^)]*)\)/);
      return `${g.key} (${m ? m[1] : g.title})`;
    })
    .join(", ");
}

/**
 * 메타 도구(그룹 카탈로그 조회 + 런타임 활성화)를 등록한다.
 * `start()`에서 동적 enable 가능 시에만 호출 — always 그룹과 같은 수명으로 동작한다.
 */
export function registerMetaTools(server: McpServer, manager: GroupManager): void {
  defineTool(
    server,
    "ncloud_list_tool_groups",
    "List all Ncloud tool groups with their services, tool counts, and current enabled/available/blocked status. Use this to discover which group to enable for a requested service.",
    {},
    async () => manager.catalog(),
    // 로컬 상태만 조회 — 외부 API 무관
    { annotations: { readOnlyHint: true, openWorldHint: false } }
  );

  defineTool(
    server,
    "ncloud_enable_tool_group",
    `Enable an Ncloud tool group at runtime so its tools become callable in the current session (no server restart needed). Available groups: ${buildEnableCatalogText()}. Enabling is idempotent — already-enabled groups return without adding tools.`,
    {
      group: z
        .string()
        .describe("Group key to enable, e.g. 'analytics', 'storage', 'monitoring'. See ncloud_list_tool_groups for the full list."),
    },
    async ({ group }) => manager.enable(group),
    // 로컬 상태 변경(도구 등록), 클라우드 무관 — 멱등(§2.1)
    { annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false } }
  );
}

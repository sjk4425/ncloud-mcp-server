import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NcloudClient } from "../client/ncloud-client.js";
import { defineTool } from "./_tool.js";
import { L, requiredError } from "./_messages.js";
import { reqField } from "./_zod.js";
import { dryRunPreview } from "./_dryrun.js";

/**
 * Global Edge (CDN) — paths/bodies verified 2026-10-02 against the official guide pages
 * (pub: edge-*, profile-*, purge-*; gov host edge.apigw.gov-ntruss.com, same operations).
 *
 *   profiles      GET  /api/v1/profiles · GET /api/v1/profiles/validation?name= · POST /api/v1/profile {name}
 *                 PUT  /api/v1/profiles/{profileId} {name} · DELETE /api/v1/profiles/{profileId}
 *                 (no single-profile GET exists — ncloud_edge_get_profile filters the list)
 *   edges         GET  /api/v1/profiles/{profileId}/cdn-edges · GET /api/v1/cdn-edges/{edgeId}
 *                 (edge-information 의 표는 단수 /cdn-edge/{edgeId} 지만 같은 페이지 curl 예시·실측(2026-11-18 민간존 200)은 복수형.
 *                  단수형은 404 "URL not found". 공공존 가이드도 같은 불일치 → 두 존 모두 복수형)
 *                 POST /api/v1/cdn-edge · PUT /api/v1/cdn-edges/{edgeId} · DELETE /api/v1/cdn-edges {edges}
 *                 POST /api/v1/cdn-edges/activate|stop {edges} · GET /api/v1/cdn-edges/{edgeId}/status
 *                 GET  /api/v1/statistics/{profileId}/{edgeId}?dateFrom&dateTo
 *   purge         POST /api/v1/purge · GET /api/v1/purge/{purgeRequestId}
 *   certificates  GET|POST /api/v1/certificate/provisioning · GET|DELETE|POST /api/v1/certificate/provisioning/{slotId}
 *                 PUT /api/v1/certificate/provisioning/{slotId}/certificates/tls · DELETE …/{slotId}/certificates
 */
/**
 * 로그 `bucketPrefix` 허용 문자 — 가이드에는 규칙이 없지만 2026-12-15 민간존 실측: `edgelog`·`log/sample` 200,
 * `ge-vod-log`·`ge_vod_log` 은 400 `0040 Field validation Error`(필드 정보 없음). 콘솔도 `-`·`_` 를 거부한다.
 * 대문자·길이·앞뒤 슬래시는 확인하지 않아 막지 않는다.
 */
const BUCKET_PREFIX_RE = /^[A-Za-z0-9/]+$/;
const bucketPrefixMessage = () =>
  L({
    ko: "잘못된 파라미터: 로그 bucketPrefix 는 영문·숫자·'/' 만 쓸 수 있습니다. '-'·'_' 는 API 가 400 0040 Field validation Error(필드 정보 없음)로 거부합니다.",
    en: "Invalid parameter: the log bucketPrefix allows only letters, digits and '/'. '-' and '_' are rejected by the API with 400 0040 Field validation Error (no field details).",
  });
const bucketPrefixSchema = () =>
  z.string().regex(BUCKET_PREFIX_RE, { message: bucketPrefixMessage() });

/** 엣지 수정(PUT) 본문 필드 — 조회 응답의 `productType` 등은 수정 본문이 아니다(엣지 생성 본문과 같은 최상위 키). */
const EDGE_EDIT_KEYS = [
  "profileId", "edgeName", "distributionConfig", "originalCopyConfig", "cachingConfig",
  "managedRule", "headerPolicies", "optimizationConfig", "accessControl",
] as const;

const REDEPLOY_NOTE =
  "A successful edit redeploys the edge (status PUBLISHING, observed 8-10 minutes) even if nothing changed; edits during that time fail with 403 code 0032 — wait until ncloud_edge_get_edge_status returns RUNNING, then retry. " +
  "A 400 code 0040 Field validation Error does not name the field; a '-' or '_' in the log bucketPrefix is a common cause.";

export function registerGlobalEdgeTools(server: McpServer, client: NcloudClient): void {
  // ─── Profile Tools ─────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_edge_list_profiles",
    "List all Global Edge CDN profiles",
    {},
    async () => {
      return client.requestRaw("GET", "/api/v1/profiles");
    }
  );

  defineTool(
    server,
    "ncloud_edge_get_profile",
    "Get a specific Global Edge profile by ID (the API has no single-profile endpoint; this filters the profile list)",
    {
      profileId: z.number(reqField("profileId")).describe("Profile ID to query"),
    },
    async (params) => {
      const result = await client.requestRaw("GET", "/api/v1/profiles");
      const list: any[] = Array.isArray(result) ? result : Array.isArray(result?.result) ? result.result : Array.isArray(result?.content) ? result.content : [];
      const found = list.find((p) => Number(p?.profileId ?? p?.id) === params.profileId);
      if (!found) {
        return {
          content: [{ type: "text" as const, text: L({ ko: `프로필 [${params.profileId}]을(를) 찾을 수 없습니다.`, en: `Profile [${params.profileId}] not found.` }) }],
          isError: true,
        };
      }
      return found;
    }
  );

  defineTool(
    server,
    "ncloud_edge_check_profile_name",
    "Check whether a Global Edge profile name is available (duplicate check)",
    {
      name: z.string(reqField("name")).describe("Profile name to check (3-35 chars: letters, digits, '-', '_')"),
    },
    async (params) => {
      return client.requestRaw("GET", "/api/v1/profiles/validation", { name: params.name });
    }
  );

  defineTool(
    server,
    "ncloud_edge_create_profile",
    "Create a new Global Edge CDN profile",
    {
      name: z.string(reqField("name")).describe("Name for the new profile (3-35 chars: letters, digits, '-', '_')"),
    },
    async (params) => {
      return client.postRequest("/api/v1/profile", { name: params.name });
    }
  );

  defineTool(
    server,
    "ncloud_edge_rename_profile",
    "Rename an existing Global Edge CDN profile",
    {
      profileId: z.number(reqField("profileId")).describe("Profile ID to rename"),
      name: z.string(reqField("name")).describe("New profile name (3-35 chars: letters, digits, '-', '_')"),
    },
    async (params) => {
      return client.putRequest(`/api/v1/profiles/${params.profileId}`, { name: params.name });
    }
  );

  defineTool(
    server,
    "ncloud_edge_delete_profile",
    "⚠️ Destructive: Permanently delete a Global Edge CDN profile. All edges under this profile must be deleted first. Set confirm=true to execute.",
    {
      profileId: z.number(reqField("profileId")).describe("Profile ID to delete"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      return client.deleteRequest(`/api/v1/profiles/${params.profileId}`);
    },
    { destructive: { message: (params) => `⚠️ This will permanently delete Global Edge Profile [${params.profileId}]. All edges under this profile must be deleted first.\n\nTo execute, call this tool again with confirm=true.` } }
  );

  // ─── Edge Query Tools ──────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_edge_list_edges",
    "List all edges under a specific Global Edge profile",
    {
      profileId: z.number(reqField("profileId")).describe("Profile ID to list edges for"),
    },
    async (params) => {
      return client.requestRaw("GET", `/api/v1/profiles/${params.profileId}/cdn-edges`);
    }
  );

  defineTool(
    server,
    "ncloud_edge_get_edge",
    "Get detailed configuration of a specific Global Edge CDN edge including origin, caching, and access control settings. For a CUSTOM_DOMAIN edge, the CNAME target to point the service domain at has been observed in distributionConfig.serviceDomain.cname (not documented in the guide); ncloud_edge_list_edges returns the user's own domain for such edges, not the CNAME target.",
    {
      edgeId: z.number(reqField("edgeId")).describe("Edge ID to query"),
    },
    async (params) => {
      return client.requestRaw("GET", `/api/v1/cdn-edges/${params.edgeId}`);
    }
  );

  // ─── Edge Create Tool ──────────────────────────────────────────────────────

  const ageTypeSchema = z.enum(["SECONDS", "MINUTES", "HOURS", "DAYS"]);
  const osRegionSchema = z.enum(["KR", "USWN", "SGN", "JPN", "DEN"]);

  defineTool(
    server,
    "ncloud_edge_create_edge",
    "Create a new Global Edge CDN edge with origin, caching, and distribution settings. Sub-objects not exposed as parameters use sensible defaults (no edge logging, no edge auth, no caching rules, no header policies, WHITELIST access control with empty lists, which means no access restriction). For full control use ncloud_edge_edit_edge after creation. Use dryRun=true to preview without creating.",
    {
      profileId: z.number(reqField("profileId")).describe("Profile ID to create the edge under"),
      edgeName: z.string(reqField("edgeName")).describe("Edge name (3-35 chars: letters, digits, '-', '_')"),
      protocolType: z.enum(["HTTPS", "ALL"]).describe("Service protocol: HTTPS or ALL (HTTP+HTTPS)"),
      regionType: z.enum(["KOREA", "JAPAN", "GLOBAL"]).describe("Service region: KOREA, JAPAN, or GLOBAL"),
      serviceDomainType: z.enum(["NCP_DOMAIN_AUTO", "NCP_DOMAIN_CUSTOM", "CUSTOM_DOMAIN"]).describe("Service domain type"),
      serviceDomainName: z.string().optional().describe("Domain name (required for NCP_DOMAIN_CUSTOM or CUSTOM_DOMAIN)"),
      certificateSlotId: z.number().optional().describe("Certificate slot ID (required for CUSTOM_DOMAIN served over HTTPS; see ncloud_edge_list_certificates)"),
      edgeLoggingBucketName: z.string().optional().describe("Enable edge logging into this Object Storage bucket (omit to disable logging)"),
      edgeLoggingRegion: osRegionSchema.optional().describe("Region of the edge-logging bucket (default KR)"),
      edgeLoggingBucketPrefix: bucketPrefixSchema().optional().describe("Log path prefix inside the logging bucket — letters, digits and '/' only ('-' and '_' are rejected by the API, observed 2026-12-15), e.g. log/sample"),
      originType: z.enum(["OBJECT_STORAGE", "LOAD_BALANCER", "API_GATEWAY", "CUSTOM"]).describe("Origin server type"),
      originRegion: osRegionSchema.optional().describe("Origin region (required for OBJECT_STORAGE or LOAD_BALANCER)"),
      originBucketName: z.string().optional().describe("Origin bucket name (required for OBJECT_STORAGE)"),
      originCustomLocation: z.string().optional().describe("Origin domain name (required for LOAD_BALANCER, API_GATEWAY, or CUSTOM)"),
      originProtocolType: z.enum(["HTTP", "HTTPS"]).optional().default("HTTP").describe("Origin protocol type"),
      originPort: z.number().optional().default(80).describe("Origin port number"),
      originPath: z.string().optional().describe("Origin path appended to origin requests, e.g. /static/"),
      forwardHostHeaderType: z.enum(["INCOMING_HOST_HEADER", "ORIGIN_HOSTNAME", "CUSTOM"]).optional().default("INCOMING_HOST_HEADER").describe("Host header forwarding type"),
      customHostHeader: z.string().optional().describe("Host header value (required when forwardHostHeaderType is CUSTOM)"),
      cacheRuleDefinitionType: z.enum(["CACHING", "BYPASS_CACHE", "ORIGIN_CACHE_CONTROL_HEADER"]).optional().default("CACHING").describe("Default caching option"),
      cacheRevalidateType: z.enum(["IF_POSSIBLE", "ALWAYS"]).optional().default("IF_POSSIBLE").describe("Stale object revalidation type"),
      cacheAgeType: ageTypeSchema.optional().default("DAYS").describe("Cache max-age unit"),
      cacheAge: z.number().optional().default(7).describe("Cache max-age (1 second to 365 days)"),
      negativeTtl: z.boolean().optional().default(true).describe("Cache origin error responses (negative TTL)"),
      cacheKeyHostname: z.enum(["INCOMING_HOST_HEADER", "ORIGIN_HOSTNAME"]).optional().default("INCOMING_HOST_HEADER").describe("Cache key hostname type"),
      cacheKeyIgnoreQueryStringType: z.enum(["ALL_IGNORED", "ALL_ALLOWED", "ALLOW_SPECIFIC_STRING"]).optional().default("ALL_ALLOWED").describe("How query strings are used in the cache key"),
      cacheKeyQueryStrings: z.array(z.string()).optional().describe("Query strings allowed in the cache key (required for ALLOW_SPECIFIC_STRING)"),
      removeVaryHeader: z.boolean().optional().default(true).describe("Remove Vary headers (other than Accept-Encoding) before caching"),
      cors: z.boolean().optional().default(false).describe("Add CORS headers (managed rule)"),
      http2: z.boolean().optional().default(true).describe("Enable HTTP/2"),
      trueClientIpHeader: z.boolean().optional().default(false).describe("Forward the client IP header to the origin"),
      hsts: z.boolean().optional().default(false).describe("Enable HSTS"),
      httpCompression: z.boolean().optional().default(true).describe("Enable Gzip/Brotli compression"),
      largeFileOptimization: z.boolean().optional().default(true).describe("Enable large file optimization"),
      // edge-create: accessControl 은 ipPolicies/geoPolicies/refererPolicies 중 하나 이상 필수. 세 목록이 모두 비면 접근 제한이 없고,
      //   API 는 지정한 type 과 무관하게 WHITELIST 로 저장한다(2026-11-18 민간존 실측: BLACKLIST 로 생성 → 조회 시 WHITELIST).
      accessControlType: z.enum(["WHITELIST", "BLACKLIST"]).optional().default("WHITELIST").describe("Access control policy type: WHITELIST allows only the listed clients, BLACKLIST blocks them. It only takes effect when at least one of the IP/geo/referer lists is non-empty; with all three lists empty the edge has no access restriction and the API stores the type as WHITELIST regardless of this value"),
      accessControlIpPolicies: z.array(z.string()).optional().describe("Client IPs or CIDR blocks for access control"),
      accessControlGeoPolicies: z.array(z.string()).optional().describe("ISO 3166-1 alpha-2 country codes for access control"),
      accessControlRefererPolicies: z.array(z.string()).optional().describe("Referer domains for access control"),
      dryRun: z.boolean().optional().default(false).describe("If true, returns a preview without actually creating the edge"),
    },
    async (params) => {
      const body: any = {
        profileId: params.profileId,
        edgeName: params.edgeName,
        distributionConfig: {
          protocolType: params.protocolType,
          regionType: params.regionType,
          serviceDomain: {
            domainType: params.serviceDomainType,
            domainName: params.serviceDomainName ?? null,
            certificate: params.certificateSlotId ? { id: params.certificateSlotId } : null,
          },
          edgeLogging: params.edgeLoggingBucketName
            ? {
                enabled: true,
                bucketPrefix: params.edgeLoggingBucketPrefix ?? null,
                objectStorage: { region: params.edgeLoggingRegion ?? "KR", bucketName: params.edgeLoggingBucketName },
              }
            : { enabled: false },
        },
        originalCopyConfig: {
          originalCopyLocation: {
            type: params.originType,
            region: params.originRegion ?? null,
            bucketName: params.originBucketName ?? null,
            customLocation: params.originCustomLocation ?? null,
          },
          forwardHostHeader: {
            type: params.forwardHostHeaderType,
            customHostHeader: params.forwardHostHeaderType === "CUSTOM" ? params.customHostHeader ?? null : null,
          },
          originalCopyProtocol: {
            type: params.originProtocolType,
            port: params.originPort,
          },
          originalCopyPath: params.originPath ?? null,
        },
        cachingConfig: {
          defaultCaching: {
            enabled: true,
            ruleDefinitionType: params.cacheRuleDefinitionType,
            cacheRevalidateConfig: {
              type: params.cacheRevalidateType,
              ageType: params.cacheAgeType,
              age: params.cacheAge,
            },
          },
          negativeTtl: params.negativeTtl,
          bypassQueryString: { enabled: false },
          cacheKeyHostname: params.cacheKeyHostname,
          cacheKeyIgnoreQueryString: params.cacheKeyIgnoreQueryStringType === "ALLOW_SPECIFIC_STRING"
            ? { type: params.cacheKeyIgnoreQueryStringType, queryStrings: params.cacheKeyQueryStrings ?? [] }
            : { type: params.cacheKeyIgnoreQueryStringType },
          removeVaryHeader: params.removeVaryHeader,
          edgeAuth: { enabled: false },
          cachingRules: [],
        },
        managedRule: {
          cors: params.cors,
          http2: params.http2,
          trueClientIpHeader: params.trueClientIpHeader,
          hsts: params.hsts,
        },
        headerPolicies: [],
        optimizationConfig: {
          httpCompression: params.httpCompression,
          largeFileOptimization: params.largeFileOptimization,
          headerMaxSize: {
            singleSize: "SIZE_16KB",
            totalSize: "SIZE_32KB",
          },
        },
        accessControl: {
          type: params.accessControlType,
          ipPolicies: params.accessControlIpPolicies ?? [],
          geoPolicies: params.accessControlGeoPolicies ?? [],
          refererPolicies: params.accessControlRefererPolicies ?? [],
        },
      };
      if (params.cors) {
        body.managedRule.corsPolicy = { allowOrigin: "*", allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: [], allowCredentials: false, useMaxAge: true };
      }

      if (params.dryRun) {
        return dryRunPreview({
          label: "🔍 Dry-Run Preview: Global Edge Creation",
          endpoint: "/api/v1/cdn-edge",
          method: "POST",
          requestParams: body,
          noun: { ko: "엣지", en: "edge" },
        });
      }

      const result = await client.postRequest("/api/v1/cdn-edge", body);
      return {
        리소스타입: "Global Edge",
        엣지명: params.edgeName,
        프로필ID: params.profileId,
        서비스영역: params.regionType,
        프로토콜: params.protocolType,
        오리진타입: params.originType,
        상태: "creating",
        edgeId: result?.result?.edgeId ?? result?.edgeId ?? result?.result?.id ?? result?.id,
        raw: result,
      };
    }
  );

  // ─── Edge Edit Tool ────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_edge_edit_edge",
    "Edit an existing Global Edge CDN edge configuration. Provide the full edge configuration as a JSON object (same shape as the create body: profileId, edgeName, distributionConfig, originalCopyConfig, cachingConfig, managedRule, headerPolicies, optimizationConfig, accessControl) — the API overwrites the whole configuration. " +
      "regionType and serviceDomain cannot change — pass their current values. productType in the ncloud_edge_get_edge result is not an edit field. To change only the log settings use ncloud_edge_set_logging. " +
      REDEPLOY_NOTE,
    {
      edgeId: z.number(reqField("edgeId")).describe("Edge ID to edit"),
      configuration: z.string(reqField("configuration")).describe("Full edge configuration as JSON string (get current config from ncloud_edge_get_edge, modify, and pass here)"),
    },
    async (params) => {
      let config: any;
      try {
        config = JSON.parse(params.configuration);
      } catch {
        return {
          content: [{ type: "text" as const, text: L({ ko: "잘못된 파라미터: 'configuration'은 유효한 JSON 문자열이어야 합니다.", en: "Invalid parameter: 'configuration' must be a valid JSON string." }) }],
          isError: true,
        };
      }
      // API 는 0040 만 주고 필드를 알려주지 않는다 — 알려진 원인(로그 prefix 특수문자)은 호출 전에 잡는다.
      const prefix = config?.distributionConfig?.edgeLogging?.bucketPrefix;
      if (typeof prefix === "string" && prefix !== "" && !BUCKET_PREFIX_RE.test(prefix)) {
        return { content: [{ type: "text" as const, text: `${bucketPrefixMessage()} (distributionConfig.edgeLogging.bucketPrefix = "${prefix}")` }], isError: true };
      }

      return client.putRequest(`/api/v1/cdn-edges/${params.edgeId}`, config);
    }
  );

  defineTool(
    server,
    "ncloud_edge_set_logging",
    "Turn edge logging on or off, or change its bucket/prefix, without rebuilding the whole edge configuration: reads the edge (GET /api/v1/cdn-edges/{edgeId}), replaces only distributionConfig.edgeLogging, and PUTs the edit fields back (productType is dropped). " +
      "Skips the PUT and reports 'no change' when the logging settings are already as requested, and refuses while the edge is not RUNNING. " +
      REDEPLOY_NOTE +
      " Use dryRun=true to see the body without editing.",
    {
      edgeId: z.number(reqField("edgeId")).describe("Edge ID"),
      enabled: z.boolean(reqField("enabled")).describe("true: send edge logs to Object Storage; false: turn logging off"),
      bucketName: z.string().optional().describe("Logging bucket name. Required when enabling unless the edge already has one"),
      region: z.enum(["KR", "USWN", "SGN", "JPN", "DEN"]).optional().describe("Region of the logging bucket (default: current value, else KR)"),
      bucketPrefix: bucketPrefixSchema().optional().describe("Log path prefix inside the bucket — letters, digits and '/' only (e.g. log/sample). Default: current value"),
      dryRun: z.boolean().optional().default(false).describe("If true, return the PUT body without editing"),
    },
    async (params) => {
      const unwrap = (r: any) => (r && typeof r === "object" && "result" in r ? r.result : r);
      const edge = unwrap(await client.requestRaw("GET", `/api/v1/cdn-edges/${params.edgeId}`));
      if (!edge || typeof edge !== "object" || !edge.distributionConfig) {
        return { content: [{ type: "text" as const, text: L({ ko: `엣지 [${params.edgeId}] 설정을 읽지 못했습니다.`, en: `Could not read the configuration of edge [${params.edgeId}].` }) }], isError: true };
      }
      const current = edge.distributionConfig.edgeLogging ?? { enabled: false };
      let next: any;
      if (params.enabled) {
        const bucketName = params.bucketName ?? current.objectStorage?.bucketName;
        if (!bucketName) {
          return { content: [{ type: "text" as const, text: L({ ko: "잘못된 파라미터: 로그를 켜려면 bucketName 이 필요합니다(현재 설정에 버킷이 없음).", en: "Invalid parameter: bucketName is required to enable logging (the edge has no logging bucket yet)." }) }], isError: true };
        }
        const prefix = params.bucketPrefix ?? current.bucketPrefix ?? null;
        if (typeof prefix === "string" && prefix !== "" && !BUCKET_PREFIX_RE.test(prefix)) {
          return { content: [{ type: "text" as const, text: `${bucketPrefixMessage()} (current bucketPrefix = "${prefix}" — pass a new bucketPrefix)` }], isError: true };
        }
        next = { enabled: true, bucketPrefix: prefix, objectStorage: { region: params.region ?? current.objectStorage?.region ?? "KR", bucketName } };
      } else {
        next = { enabled: false };
      }

      const same = params.enabled
        ? current.enabled === true &&
          (current.bucketPrefix ?? null) === next.bucketPrefix &&
          current.objectStorage?.bucketName === next.objectStorage.bucketName &&
          (current.objectStorage?.region ?? "KR") === next.objectStorage.region
        : current.enabled !== true;
      if (same) {
        return { changed: false, edgeId: params.edgeId, edgeLogging: current, note: "Logging is already set as requested — no edit sent (an edit would redeploy the edge)." };
      }

      const body: Record<string, unknown> = {};
      for (const k of EDGE_EDIT_KEYS) if (k in edge) body[k] = edge[k];
      body.distributionConfig = { ...edge.distributionConfig, edgeLogging: next };

      if (params.dryRun) {
        return dryRunPreview({
          label: "🔍 Dry-Run Preview: Global Edge Logging",
          endpoint: `/api/v1/cdn-edges/${params.edgeId}`,
          method: "PUT",
          requestParams: body,
          noun: { ko: "엣지", en: "edge" },
          notes: { before: current, after: next, redeploy: "PUBLISHING ~8-10 min after the edit" },
        });
      }

      const status = unwrap(await client.requestRaw("GET", `/api/v1/cdn-edges/${params.edgeId}/status`));
      if (typeof status === "string" && status !== "RUNNING") {
        return {
          content: [{ type: "text" as const, text: L({
            ko: `엣지 [${params.edgeId}] 상태가 ${status} 라 지금은 수정할 수 없습니다(배포 중이면 403 0032). ncloud_edge_get_edge_status 가 RUNNING 이 된 뒤 다시 실행하세요.`,
            en: `Edge [${params.edgeId}] is ${status}, so it cannot be edited now (403 0032 while publishing). Retry after ncloud_edge_get_edge_status returns RUNNING.`,
          }) }],
          isError: true,
        };
      }

      const result = await client.putRequest(`/api/v1/cdn-edges/${params.edgeId}`, body);
      return { changed: true, edgeId: params.edgeId, before: current, after: next, note: "The edge is redeploying (PUBLISHING, ~8-10 min). Check ncloud_edge_get_edge_status.", raw: result };
    }
  );

  // ─── Edge Delete Tool ──────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_edge_delete_edge",
    "⚠️ Destructive: Permanently delete one or more Global Edge CDN edges. Edges must be in Stopped status. Set confirm=true to execute.",
    {
      edgeIds: z.array(z.number()).min(1, requiredError("edgeIds")).describe("Edge IDs to delete"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      return client.deleteRequest("/api/v1/cdn-edges", { edges: params.edgeIds });
    },
    { destructive: { message: (params) => `⚠️ This will permanently delete Global Edge [${(params.edgeIds ?? []).join(", ")}]. The edges must be in Stopped status. All cached content will be purged.\n\nTo execute, call this tool again with confirm=true.` } }
  );

  // ─── Purge Tools ───────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_edge_purge",
    "Run a cache purge (invalidation) on a Global Edge CDN edge. Supports purging all content, by directory, pattern, or specific URLs. Returns a purge request ID (check with ncloud_edge_get_purge_request).",
    {
      edgeId: z.number(reqField("edgeId")).describe("Edge ID to purge cache for"),
      purgeType: z.enum(["ALL", "DIRECTORY", "PATTERN", "URL"]).describe("Purge type: ALL (purge everything), DIRECTORY (by directory path), PATTERN (directory + extension), URL (specific files)"),
      purgeTarget: z.array(z.string()).optional().describe("Purge target list (omit for ALL type). DIRECTORY: /path/*, PATTERN: /path/*.ext, URL: /path/file.ext"),
    },
    async (params) => {
      const body: any = {
        edgeId: params.edgeId,
        purgeType: params.purgeType,
      };
      if (params.purgeType !== "ALL") {
        if (!params.purgeTarget || params.purgeTarget.length === 0) {
          return {
            content: [{ type: "text" as const, text: L({ ko: `purgeType=${params.purgeType} 에는 purgeTarget 이 필요합니다.`, en: `purgeTarget is required when purgeType is ${params.purgeType}.` }) }],
            isError: true,
          };
        }
        body.purgeTarget = params.purgeTarget;
      }

      return client.postRequest("/api/v1/purge", body);
    }
  );

  defineTool(
    server,
    "ncloud_edge_get_purge_request",
    "Get the status/details of a Global Edge purge request",
    {
      purgeRequestId: z.number(reqField("purgeRequestId")).describe("Purge request ID returned by ncloud_edge_purge"),
    },
    async (params) => {
      return client.requestRaw("GET", `/api/v1/purge/${params.purgeRequestId}`);
    }
  );

  // ─── Edge Operation Tools ────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_edge_start_edge",
    "Start (activate) stopped Global Edge CDN edges to resume content delivery",
    {
      edgeIds: z.array(z.number()).min(1, requiredError("edgeIds")).describe("Edge IDs to activate"),
    },
    async (params) => {
      return client.postRequest("/api/v1/cdn-edges/activate", { edges: params.edgeIds });
    }
  );

  defineTool(
    server,
    "ncloud_edge_stop_edge",
    "Stop running Global Edge CDN edges. Stopped edges do not serve content.",
    {
      edgeIds: z.array(z.number()).min(1, requiredError("edgeIds")).describe("Edge IDs to stop"),
    },
    async (params) => {
      return client.postRequest("/api/v1/cdn-edges/stop", { edges: params.edgeIds });
    }
  );

  defineTool(
    server,
    "ncloud_edge_get_edge_status",
    "Get the current operational status of a Global Edge CDN edge",
    {
      edgeId: z.number(reqField("edgeId")).describe("Edge ID to check status for"),
    },
    async (params) => {
      return client.requestRaw("GET", `/api/v1/cdn-edges/${params.edgeId}/status`);
    }
  );

  defineTool(
    server,
    "ncloud_edge_get_edge_stats",
    "Get traffic statistics summary for a Global Edge CDN edge within a time range (UTC, up to 730 days back)",
    {
      profileId: z.number(reqField("profileId")).describe("Profile ID that the edge belongs to"),
      edgeId: z.number(reqField("edgeId")).describe("Edge ID to get statistics for"),
      dateFrom: z.string(reqField("dateFrom")).describe("Start date-time (ISO 8601 UTC, e.g. 2025-07-17T07:00:00Z)"),
      dateTo: z.string(reqField("dateTo")).describe("End date-time (ISO 8601 UTC, e.g. 2025-07-17T08:00:00Z)"),
    },
    async (params) => {
      return client.requestRaw("GET", `/api/v1/statistics/${params.profileId}/${params.edgeId}`, {
        dateFrom: params.dateFrom,
        dateTo: params.dateTo,
      });
    }
  );

  // ─── Certificate Tools ─────────────────────────────────────────────────────

  const tlsVersionSchema = z.enum(["TLS_ALL_VERSIONS", "TLS_MIN_VERSION_1_2"]);
  const cipherProfileSchema = z.enum(["DEFAULT", "GENERAL", "STRICT"]);

  defineTool(
    server,
    "ncloud_edge_list_certificates",
    "List provisioned SSL/TLS certificate slots for Global Edge CDN",
    {
      pageNo: z.number().optional().describe("Page number (default 1)"),
      offset: z.number().optional().describe("Items per page (default 15)"),
    },
    async (params) => {
      return client.requestRaw("GET", "/api/v1/certificate/provisioning", { pageNo: params.pageNo, offset: params.offset });
    }
  );

  defineTool(
    server,
    "ncloud_edge_provision_certificate",
    "Provision certificates from Certificate Manager into a new Global Edge certificate slot for custom domains",
    {
      serviceRegion: z.enum(["KR_JP", "KR_JP_GLOBAL"]).describe("Service region: KR_JP (one KR/JP certificate) or KR_JP_GLOBAL (one KR/JP + one global certificate)"),
      cmCertificateIds: z.array(z.number()).min(1, requiredError("cmCertificateIds")).describe("Certificate Manager certificate numbers"),
      tlsVersion: tlsVersionSchema.describe("Supported TLS versions (TLS_MIN_VERSION_1_2 recommended)"),
      cipherProfile: cipherProfileSchema.describe("Cipher profile (STRICT not allowed with TLS_ALL_VERSIONS)"),
    },
    async (params) => {
      return client.postRequest("/api/v1/certificate/provisioning", {
        serviceRegion: params.serviceRegion,
        cmCertificateIds: params.cmCertificateIds,
        tlsVersion: params.tlsVersion,
        cipherProfile: params.cipherProfile,
      });
    }
  );

  defineTool(
    server,
    "ncloud_edge_get_certificate",
    "Get details of a Global Edge certificate slot (certificates provisioned in the slot)",
    {
      slotId: z.number(reqField("slotId")).describe("Certificate slot ID"),
      pageNo: z.number().optional().describe("Page number (default 1)"),
      offset: z.number().optional().describe("Items per page (default 15)"),
    },
    async (params) => {
      return client.requestRaw("GET", `/api/v1/certificate/provisioning/${params.slotId}`, { pageNo: params.pageNo, offset: params.offset });
    }
  );

  defineTool(
    server,
    "ncloud_edge_add_certificate_to_slot",
    "Add a Global Edge Dedicated certificate (from Certificate Manager) to an existing certificate slot",
    {
      slotId: z.number(reqField("slotId")).describe("Certificate slot ID"),
      cmCertificateId: z.number(reqField("cmCertificateId")).describe("Certificate Manager certificate number (Global Edge Dedicated type)"),
    },
    async (params) => {
      return client.postRequest(`/api/v1/certificate/provisioning/${params.slotId}`, { cmCertificateId: params.cmCertificateId });
    }
  );

  defineTool(
    server,
    "ncloud_edge_update_certificate_tls",
    "Update the TLS version and cipher profile of a Global Edge certificate slot",
    {
      slotId: z.number(reqField("slotId")).describe("Certificate slot ID"),
      tlsVersion: tlsVersionSchema.describe("Supported TLS versions"),
      cipherProfile: cipherProfileSchema.describe("Cipher profile (STRICT not allowed with TLS_ALL_VERSIONS)"),
    },
    async (params) => {
      return client.putRequest(`/api/v1/certificate/provisioning/${params.slotId}/certificates/tls`, {
        tlsVersion: params.tlsVersion,
        cipherProfile: params.cipherProfile,
      });
    }
  );

  defineTool(
    server,
    "ncloud_edge_remove_certificates_from_slot",
    "⚠️ Destructive: Remove specific certificates (expired or superseded Global Edge Dedicated certificates) from a certificate slot. Set confirm=true to execute.",
    {
      slotId: z.number(reqField("slotId")).describe("Certificate slot ID"),
      certificateItemIds: z.array(z.number()).min(1, requiredError("certificateItemIds")).describe("Certificate numbers to remove from the slot"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      return client.deleteRequest(`/api/v1/certificate/provisioning/${params.slotId}/certificates`, { certificateItemIds: params.certificateItemIds });
    },
    { destructive: { message: (params) => `⚠️ This will remove certificates [${(params.certificateItemIds ?? []).join(", ")}] from Global Edge certificate slot [${params.slotId}].\n\nTo execute, call this tool again with confirm=true.` } }
  );

  defineTool(
    server,
    "ncloud_edge_delete_certificate",
    "⚠️ Destructive: Delete a Global Edge certificate slot. The slot must not be in use by any edge. Set confirm=true to execute.",
    {
      slotId: z.number(reqField("slotId")).describe("Certificate slot ID to delete"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      return client.deleteRequest(`/api/v1/certificate/provisioning/${params.slotId}`);
    },
    { destructive: { message: (params) => `⚠️ This will permanently delete Global Edge certificate slot [${params.slotId}]. The slot must not be in use by any edge.\n\nTo execute, call this tool again with confirm=true.` } }
  );
}

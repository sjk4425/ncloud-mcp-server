import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NcloudClient } from "../client/ncloud-client.js";
import { defineTool } from "./_tool.js";
import { L } from "./_messages.js";
import { dryRunPreview } from "./_dryrun.js";
import type { Zone } from "../client/endpoints.js";
import { amdNote, CPU_VENDOR_DESC, filterSpecsByVendor, intelSpecWarning, kvmSpecExample } from "./_intel-spec.js";

// 인스턴스 태그는 조회하지 않는다. 세 존 가이드의 getInstanceTagList 는 Classic Server API(compute-server) 문서뿐이고
// VPC(/vserver/v2) 경로는 민간존·금융존 모두 404(에러 코드 300 URL not found)였다(금융존 테스트 E-05, 2026-10-30 민간존 실호출).
export interface ComputeServerToolOptions {
  /** 서버 프로세스의 존. 공공존 전용 설명 문구(2026-10-22 릴리스 노트) 분기에만 쓴다. */
  zone?: Zone;
}

export function registerComputeServerTools(server: McpServer, client: NcloudClient, opts: ComputeServerToolOptions = {}): void {
  const gov = opts.zone === "gov";
  // ─── Query Tools ───────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_list_servers",
    "List all server instances in the current region",
    {
      serverInstanceNoList: z.array(z.string()).optional().describe("Filter by server instance numbers"),
      vpcNo: z.string().optional().describe("Filter by VPC number"),
      pageNo: z.number().optional().describe("Page number for pagination"),
      pageSize: z.number().optional().describe("Page size for pagination"),
    },
    async (params) => {
      return client.request("/vserver/v2/getServerInstanceList", params);
    }
  );

  defineTool(
    server,
    "ncloud_get_server_detail",
    "Get one server instance plus what is attached to it: block storages (boot + additional, with size/type/product code). Instance tags are not included — the VPC Server API has no tag lookup. The Server API's detail payload is field-for-field identical to the list entry, so the extra context is what makes this tool worth calling over ncloud_list_servers. Billing type / contract are NOT in the Server API — price a server with ncloud_get_product_price_list (billing group) using serverProductCode or serverSpecCode.",
    {
      serverInstanceNo: z.string().describe("Server instance number to query"),
      includeRelated: z.boolean().optional().default(true).describe("Also fetch attached block storages (one extra read call). false = bare getServerInstanceDetail payload."),
    },
    async (params) => {
      const detail = await client.request("/vserver/v2/getServerInstanceDetail", { serverInstanceNo: params.serverInstanceNo });
      const instance = detail?.serverInstanceList?.[0];
      if (!params.includeRelated || !instance) return detail;

      // 관련 리소스 조회는 진단 성격이다 — 실패해도 본체 상세는 돌려준다.
      const [bs] = await Promise.allSettled([
        client.request("/vserver/v2/getBlockStorageInstanceList", { serverInstanceNo: params.serverInstanceNo }),
      ]);
      const relatedErrors: Record<string, string> = {};
      let blockStorages: unknown[] | undefined;
      if (bs.status === "fulfilled") {
        blockStorages = (bs.value?.blockStorageInstanceList ?? []).map((b: any) => ({
          blockStorageInstanceNo: b.blockStorageInstanceNo,
          blockStorageName: b.blockStorageName,
          sizeGB: typeof b.blockStorageSize === "number" ? Math.round(b.blockStorageSize / 1024 / 1024 / 1024) : undefined,
          type: b.blockStorageType?.code,
          volumeType: b.blockStorageVolumeType?.code ?? b.blockStorageDiskDetailType?.code,
          status: b.blockStorageInstanceStatusName ?? b.blockStorageInstanceStatus?.code,
          deviceName: b.deviceName,
          blockStorageProductCode: b.blockStorageProductCode,
          isReturnProtection: b.isReturnProtection,
        }));
      } else {
        relatedErrors.blockStorages = String(bs.reason?.message ?? bs.reason);
      }
      return {
        serverInstance: instance,
        ...(blockStorages !== undefined ? { blockStorages } : {}),
        ...(Object.keys(relatedErrors).length > 0 ? { relatedErrors } : {}),
        pricingHint: L({
          ko: "과금 유형·약정 정보는 Server API에 없습니다. 단가는 billing 그룹의 ncloud_get_product_price_list에 serverProductCode(또는 serverSpecCode)·blockStorageProductCode를 넘겨 조회하세요.",
          en: "Billing type and contract are not exposed by the Server API. For unit prices call ncloud_get_product_price_list (billing group) with serverProductCode (or serverSpecCode) and blockStorageProductCode.",
        }),
      };
    }
  );

  defineTool(
    server,
    "ncloud_get_root_password",
    "Get the root password for a server instance",
    {
      serverInstanceNo: z.string().describe("Server instance number"),
      privateKey: z.string().optional().describe("Private key to decrypt the password"),
    },
    async (params) => {
      return client.request("/vserver/v2/getRootPassword", params);
    }
  );


  // ─── Image & Spec Tools ────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_get_server_images",
    "List available server images (supports Gen2 XEN and Gen3 KVM)",
    {
      serverImageNoList: z.array(z.string()).optional().describe("Filter by server image numbers"),
      serverImageName: z.string().optional().describe("Filter by image name"),
      serverImageTypeCodeList: z.array(z.string()).optional().describe("Filter by image type (SELF | NCP)"),
      hypervisorTypeCodeList: z.array(z.string()).optional().describe("Filter by hypervisor type (XEN | KVM)"),
      osTypeCodeList: z.array(z.string()).optional().describe("Filter by OS type (CENTOS | UBUNTU | WINDOWS | ROCKY | NAVIX)"),
      platformCategoryCodeList: z.array(z.string()).optional().describe("Filter by platform category (OS | APP | DBMS | GPU)"),
      serverImageStatusCode: z.string().optional().describe("Filter by image status (INIT | CREAT | CREFL)"),
      pageNo: z.number().optional().describe("Page number for pagination"),
      pageSize: z.number().optional().describe("Page size for pagination"),
      sortedBy: z.string().optional().describe("Sort field"),
      sortingOrder: z.string().optional().describe("Sort order (ASC | DESC)"),
    },
    async (params) => {
      return client.request("/vserver/v2/getServerImageList", params);
    }
  );

  defineTool(
    server,
    "ncloud_get_server_specs",
    `List available server specifications (supports Gen2 XEN and Gen3 KVM). Use serverImageNo from ncloud_get_server_images to filter compatible specs.${amdNote(opts.zone)}`,
    {
      serverImageNo: z.string().optional().describe("Server image number to filter compatible specs (from ncloud_get_server_images)"),
      serverSpecCodeList: z.array(z.string()).optional().describe(`Filter by server spec codes (e.g., ${kvmSpecExample(opts.zone, 1)}, m2-g2-h100)`),
      hypervisorTypeCodeList: z.array(z.string()).optional().describe("Filter by hypervisor type (XEN | KVM)"),
      zoneCode: z.string().optional().describe("Filter by zone code"),
      cpuVendor: z.enum(["AMD", "INTEL"]).optional().describe(CPU_VENDOR_DESC),
    },
    async (params) => {
      const { cpuVendor, ...apiParams } = params;
      const result = await client.request("/vserver/v2/getServerSpecList", apiParams);
      return filterSpecsByVendor(result, cpuVendor, "serverSpecList");
    }
  );

  defineTool(
    server,
    "ncloud_get_member_server_image_list",
    "List member server images (custom images created from running servers)",
    {
      memberServerImageInstanceNoList: z.array(z.string()).optional().describe("Filter by member server image instance numbers"),
    },
    async (params) => {
      return client.request("/vserver/v2/getMemberServerImageInstanceList", params);
    }
  );


  // ─── Create Tools ──────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_create_server",
    `Create a new server instance. For KVM (Gen3): use serverImageNo + serverSpecCode; for the boot volume (blockStorageMappingList order 0), prefer CB2 unless the user asks otherwise — CB2 is the recommended default for Gen3 KVM (volume type cannot be changed after creation). For XEN (Gen2): use serverImageProductCode + serverProductCode, or serverImageNo + serverSpecCode. Use dryRun=true to preview without creating.${amdNote(opts.zone)}`,
    {
      serverImageNo: z.string().optional().describe("Server image number from ncloud_get_server_images (required for KVM/Gen3)"),
      serverImageProductCode: z.string().optional().describe("Server image product code (legacy, XEN/RHV only)"),
      memberServerImageInstanceNo: z.string().optional().describe("Member server image instance number (custom image)"),
      serverSpecCode: z.string().optional().describe(`Server spec code from ncloud_get_server_specs (required for KVM/Gen3, e.g., ${kvmSpecExample(opts.zone)})`),
      serverProductCode: z.string().optional().describe("Server product code (legacy, XEN/RHV only, use with serverImageProductCode)"),
      vpcNo: z.string().describe("VPC number"),
      subnetNo: z.string().describe("Subnet number"),
      serverName: z.string().optional().describe("Server name (lowercase+numbers+hyphen, 3-30 chars)"),
      serverDescription: z.string().optional().describe("Server description"),
      loginKeyName: z.string().optional().describe("Login key name for SSH access"),
      initScriptNo: z.string().optional().describe("Init script number"),
      feeSystemTypeCode: z.string().optional().describe("Fee system type (MTRAT: hourly, FXSUM: monthly)"),
      associateWithPublicIp: z.boolean().optional().describe("Associate a new public IP on creation"),
      isProtectServerTermination: z.boolean().optional().describe("Enable termination protection"),
      placementGroupNo: z.string().optional().describe("Placement group number"),
      networkInterfaceList: z.array(z.object({
        networkInterfaceOrder: z.number().describe("Network interface order (0 for primary)"),
        accessControlGroupNoList: z.array(z.string()).optional().describe("ACG numbers for this NIC (max 3)"),
        subnetNo: z.string().optional().describe("Subnet number for this NIC"),
        ip: z.string().optional().describe("Specific IP address for this NIC"),
      })).optional().describe("Network interface configuration list"),
      blockStorageMappingList: z.array(z.object({
        order: z.number().min(0).max(20).describe("Storage order. 0 = boot(root) volume (exactly one required when this list is set), 1-20 = additional volumes"),
        blockStorageVolumeTypeCode: z.string().optional().describe("Volume type code: CB1 | CB2 | FB1 | FB2. Use ncloud_get_block_storage_volume_types to check availability. Cannot be changed after creation."),
        blockStorageSize: z.number().optional().describe("Volume size in GB (10GB increments)"),
        blockStorageName: z.string().optional().describe("Volume name"),
        snapshotInstanceNo: z.string().optional().describe("Snapshot instance number to create this volume from"),
      })).optional().describe("Block storage mapping — KVM (Gen3) only. Selects the boot volume type (order 0) and/or creates additional volumes at server creation. Recommendation: for a KVM boot volume set order 0 + blockStorageVolumeTypeCode 'CB2' unless the user asks otherwise. If omitted entirely, the API default (CB1) is used. Not supported on XEN (Gen2)."),
      dryRun: z.boolean().optional().default(false).describe("If true, returns a preview without actually creating the server"),
    },
    async (params) => {
      // blockStorageMappingList 검증 (KVM 전용, order 0 = 부팅 볼륨). dryRun 전에 수행해 프리뷰도 검증되게 한다.
      if (params.blockStorageMappingList && params.blockStorageMappingList.length > 0) {
        const list = params.blockStorageMappingList;
        if (list.length > 21) {
          return { content: [{ type: "text" as const, text: "blockStorageMappingList supports at most 21 entries (1 boot + 20 additional)." }], isError: true };
        }
        if (list.filter((b) => b.order === 0).length !== 1) {
          return { content: [{ type: "text" as const, text: "blockStorageMappingList must contain exactly one boot volume entry (order=0)." }], isError: true };
        }
        const orders = list.map((b) => b.order);
        if (new Set(orders).size !== orders.length) {
          return { content: [{ type: "text" as const, text: "blockStorageMappingList order values must be unique (0=boot, 1-20=additional)." }], isError: true };
        }
      }

      const { dryRun, networkInterfaceList, blockStorageMappingList, ...apiParams } = params;
      const requestParams: any = { ...apiParams };

      if (blockStorageMappingList) {
        for (let i = 0; i < blockStorageMappingList.length; i++) {
          const bs = blockStorageMappingList[i];
          const p = `blockStorageMappingList.${i + 1}`;
          requestParams[`${p}.order`] = bs.order;
          if (bs.blockStorageVolumeTypeCode) requestParams[`${p}.blockStorageVolumeTypeCode`] = bs.blockStorageVolumeTypeCode;
          if (bs.blockStorageSize !== undefined) requestParams[`${p}.blockStorageSize`] = bs.blockStorageSize;
          if (bs.blockStorageName) requestParams[`${p}.blockStorageName`] = bs.blockStorageName;
          if (bs.snapshotInstanceNo) requestParams[`${p}.snapshotInstanceNo`] = bs.snapshotInstanceNo;
        }
      }

      if (networkInterfaceList) {
        for (let i = 0; i < networkInterfaceList.length; i++) {
          const nic = networkInterfaceList[i];
          requestParams[`networkInterfaceList.${i + 1}.networkInterfaceOrder`] = nic.networkInterfaceOrder;
          if (nic.accessControlGroupNoList) {
            for (let j = 0; j < nic.accessControlGroupNoList.length; j++) {
              requestParams[`networkInterfaceList.${i + 1}.accessControlGroupNoList.${j + 1}`] = nic.accessControlGroupNoList[j];
            }
          }
          if (nic.subnetNo) {
            requestParams[`networkInterfaceList.${i + 1}.subnetNo`] = nic.subnetNo;
          }
          if (nic.ip) {
            requestParams[`networkInterfaceList.${i + 1}.ip`] = nic.ip;
          }
        }
      }

      const intelWarning = intelSpecWarning(params.serverSpecCode, opts.zone, client.getRegionCode(), "ncloud_get_server_specs (cpuVendor=AMD)");

      if (dryRun) {
        // 리스트 파라미터가 `blockStorageMappingList.1.order` 형태로 평탄화된 뒤의
        // 최종 전송 객체를 보여준다 — 입력 구조를 그대로 찍으면 평탄화 결함을 놓친다.
        return dryRunPreview({
          label: "🔍 Dry-Run Preview: Server Creation",
          endpoint: "/vserver/v2/createServerInstances",
          requestParams,
          noun: { ko: "서버", en: "server" },
          notes: {
            hint_KVM: L({ ko: "KVM(Gen3) 서버: serverImageNo + serverSpecCode 조합 필수", en: "KVM (Gen3) server: serverImageNo + serverSpecCode combination required" }),
            hint_XEN: L({ ko: "XEN(Gen2) 서버: serverImageProductCode + serverProductCode 또는 serverImageNo + serverSpecCode", en: "XEN (Gen2) server: serverImageProductCode + serverProductCode, or serverImageNo + serverSpecCode" }),
            ...(intelWarning ? { intelSpecWarning: intelWarning } : {}),
          },
        });
      }

      const result = await client.request("/vserver/v2/createServerInstances", requestParams);
      const instance = result.serverInstanceList?.[0];
      const summary = {
        리소스타입: "Server",
        리소스ID: instance?.serverInstanceNo ?? "unknown",
        리소스명: instance?.serverName ?? params.serverName ?? "unknown",
        상태: instance?.serverInstanceStatus?.codeName ?? "creating",
        생성시각: instance?.createDate ?? new Date().toISOString(),
        서버스펙: params.serverSpecCode ?? params.serverProductCode ?? "default",
        이미지: params.serverImageNo ?? params.serverImageProductCode ?? params.memberServerImageInstanceNo ?? "unknown",
        VPC: params.vpcNo,
        서브넷: params.subnetNo,
        사설IP: instance?.privateIp ?? "pending",
        ...(intelWarning ? { 경고: intelWarning } : {}),
      };
      return summary;
    }
  );

  defineTool(
    server,
    "ncloud_create_server_image",
    "Create a server image from an existing server instance",
    {
      serverInstanceNo: z.string().describe("Server instance number to create image from"),
      serverImageName: z.string().optional().describe("Name for the new server image"),
      serverImageDescription: z.string().optional().describe("Description for the new server image"),
    },
    async (params) => {
      return client.request("/vserver/v2/createServerImage", params);
    }
  );

  defineTool(
    server,
    "ncloud_create_member_server_image",
    "Create a member server image from a running server instance",
    {
      serverInstanceNo: z.string().describe("Server instance number to create member image from"),
      memberServerImageName: z.string().optional().describe("Name for the member server image"),
      memberServerImageDescription: z.string().optional().describe("Description for the member server image"),
    },
    async (params) => {
      return client.request("/vserver/v2/createMemberServerImageInstance", params);
    }
  );


  // ─── Operation Tools (non-destructive) ─────────────────────────────────────

  defineTool(
    server,
    "ncloud_start_server",
    "Start one or more stopped server instances",
    {
      serverInstanceNoList: z.array(z.string()).min(1).describe("List of server instance numbers to start"),
    },
    async (params) => {
      return client.request("/vserver/v2/startServerInstances", params);
    }
  );

  defineTool(
    server,
    "ncloud_stop_server",
    "Stop one or more running server instances",
    {
      serverInstanceNoList: z.array(z.string()).min(1).describe("List of server instance numbers to stop"),
    },
    async (params) => {
      return client.request("/vserver/v2/stopServerInstances", params);
    }
  );

  defineTool(
    server,
    "ncloud_reboot_server",
    "Reboot one or more running server instances",
    {
      serverInstanceNoList: z.array(z.string()).min(1).describe("List of server instance numbers to reboot"),
    },
    async (params) => {
      return client.request("/vserver/v2/rebootServerInstances", params);
    }
  );

  defineTool(
    server,
    "ncloud_change_server_spec",
    "Change the server spec (product code) of a stopped server instance",
    {
      serverInstanceNo: z.string().describe("Server instance number to change spec"),
      serverProductCode: z.string().describe("New server product code"),
    },
    async (params) => {
      return client.request("/vserver/v2/changeServerInstanceSpec", params);
    }
  );

  defineTool(
    server,
    "ncloud_set_protect_termination",
    "Set or unset termination protection on a server instance",
    {
      serverInstanceNo: z.string().describe("Server instance number"),
      isProtectServerTermination: z.boolean().describe("Whether to enable termination protection"),
    },
    async (params) => {
      return client.request("/vserver/v2/setProtectServerTermination", params);
    }
  );


  // ─── Destructive Tools (with confirm gate) ─────────────────────────────────

  defineTool(
    server,
    "ncloud_terminate_server",
    "⚠️ Destructive: Permanently terminate (delete) one or more server instances. Requires each server to be STOPPED (status NSTOP) and not termination-protected — this tool pre-checks status and returns what to stop/unprotect first instead of failing. Set confirm=true to execute.",
    {
      serverInstanceNoList: z.array(z.string()).min(1).describe("List of server instance numbers to terminate"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, ...apiParams } = params;
      const serverInstanceNoList: string[] = apiParams.serverInstanceNoList;

      // 사전확인: 반납은 정지(NSTOP) + 반납보호 해제 서버만 가능(공식 문서). 조건 미충족 서버가 있으면
      // terminate API를 호출하지 않고, "무엇을 어떻게 선행해야 하는지" 실행 가능한 안내를 반환한다.
      const statusResp = await client.request("/vserver/v2/getServerInstanceList", { serverInstanceNoList });
      const instances: any[] = statusResp.serverInstanceList ?? [];
      let anyRunning = false;
      let anyProtected = false;
      const blockedServers: Array<{ serverInstanceNo: string; serverName?: string; status?: string; reasons: string[] }> = [];
      for (const s of instances) {
        const statusCode: string | undefined = s.serverInstanceStatus?.code;
        const reasons: string[] = [];
        if (statusCode !== "NSTOP") {
          anyRunning = true;
          reasons.push(L({
            ko: `정지되지 않음(현재: ${s.serverInstanceStatusName ?? statusCode ?? "unknown"})`,
            en: `not stopped (current: ${s.serverInstanceStatusName ?? statusCode ?? "unknown"})`,
          }));
        }
        if (s.isProtectServerTermination) {
          anyProtected = true;
          reasons.push(L({ ko: "반납 보호 활성화됨", en: "termination protection enabled" }));
        }
        if (reasons.length > 0) {
          blockedServers.push({ serverInstanceNo: s.serverInstanceNo, serverName: s.serverName, status: statusCode, reasons });
        }
      }

      if (blockedServers.length > 0) {
        const steps: string[] = [];
        if (anyRunning) {
          steps.push(L({
            ko: "먼저 ncloud_stop_server로 정지한 뒤 ncloud_get_server_detail로 상태가 STOPPED(NSTOP)인지 확인",
            en: "Stop first with ncloud_stop_server, then verify STOPPED (NSTOP) via ncloud_get_server_detail",
          }));
        }
        if (anyProtected) {
          steps.push(L({
            ko: "반납 보호는 ncloud_set_protect_termination으로 해제",
            en: "Disable termination protection with ncloud_set_protect_termination",
          }));
        }
        steps.push(L({ ko: "그런 다음 confirm=true로 다시 반납", en: "Then re-run terminate with confirm=true" }));
        return {
          label: L({ ko: "⏸️ 반납 보류 — 선행 조건 미충족", en: "⏸️ Termination halted — preconditions not met" }),
          terminated: false,
          blockedServers,
          nextSteps: steps,
        };
      }

      const result = await client.request("/vserver/v2/terminateServerInstances", apiParams);
      return result;
    },
    { destructive: { action: "terminate", noun: "Server", describe: (params) => params.serverInstanceNoList.join(", ") } }
  );

  defineTool(
    server,
    "ncloud_delete_server_images",
    // Guide compute-vserver-serverimage-deleteserverimage (pub/gov, verified 2026-10-02): /vserver/v2/deleteServerImage with
    // serverImageNoList.N. `deleteServerImageInstances` exists in no zone's guide. Member (user-created) images use
    // ncloud_delete_member_server_images.
    "⚠️ Destructive: Delete one or more server images (serverImageNo from ncloud_get_server_images). For user-created member images use ncloud_delete_member_server_images. Set confirm=true to execute.",
    {
      serverImageNoList: z.array(z.string()).min(1).describe("List of server image numbers to delete"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, ...apiParams } = params;
      const result = await client.request("/vserver/v2/deleteServerImage", apiParams);
      return result;
    },
    { destructive: { noun: "ServerImage", describe: (params) => params.serverImageNoList.join(", ") } }
  );

  defineTool(
    server,
    "ncloud_delete_member_server_images",
    "⚠️ Destructive: Delete one or more member server image instances. Set confirm=true to execute.",
    {
      memberServerImageInstanceNoList: z.array(z.string()).min(1).describe("List of member server image instance numbers to delete"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, ...apiParams } = params;
      const result = await client.request("/vserver/v2/deleteMemberServerImageInstances", apiParams);
      return result;
    },
    { destructive: { noun: "MemberServerImage", describe: (params) => params.memberServerImageInstanceNoList.join(", ") } }
  );


  // ─── Server Instance — Additional APIs ─────────────────────────────────────

  defineTool(
    server,
    "ncloud_get_root_password_list",
    "List server instances that can retrieve root password",
    {
      rootPasswordServerInstanceNoList: z.array(z.string()).optional().describe("Filter by server instance numbers for root password retrieval"),
      pageNo: z.number().optional().describe("Page number for pagination"),
      pageSize: z.number().optional().describe("Page size for pagination"),
    },
    async (params) => {
      return client.request("/vserver/v2/getRootPasswordServerInstanceList", params);
    }
  );

  defineTool(
    server,
    "ncloud_interrupt_server",
    // 공공존 2026-10-22: 대상이 XEN Windows → KVM Linux/Windows + XEN Windows 로 확대(compute-vserver-server-interruptserverinstance).
    gov
      ? "Interrupt a server instance for diagnostics of abnormal behavior. Supported targets: Linux and Windows servers on the KVM hypervisor, and Windows servers on the XEN hypervisor."
      : "Interrupt a server instance for diagnostics of abnormal behavior",
    {
      serverInstanceNo: z.string().describe("Server instance number to interrupt"),
    },
    async (params) => {
      return client.request("/vserver/v2/interruptServerInstance", params);
    }
  );


  // ─── Server Image — Additional APIs ────────────────────────────────────────

  defineTool(
    server,
    "ncloud_get_server_image_detail",
    "Get detailed information about a specific server image",
    {
      serverImageNo: z.string().describe("Server image number to query"),
    },
    async (params) => {
      return client.request("/vserver/v2/getServerImageDetail", params);
    }
  );

  defineTool(
    server,
    "ncloud_create_server_image_from_snapshot",
    "Create a server image from block storage snapshots",
    {
      originalServerImageNo: z.string().describe("Original server image number"),
      blockStorageSnapshotInstanceNoList: z.array(z.string()).min(1).describe("List of block storage snapshot instance numbers"),
      serverImageName: z.string().optional().describe("Name for the new server image"),
      serverImageDescription: z.string().optional().describe("Description for the new server image"),
    },
    async (params) => {
      return client.request("/vserver/v2/createServerImageFromSnapshot", params);
    }
  );

  defineTool(
    server,
    "ncloud_get_member_server_image_detail",
    "Get detailed information about a member server image instance",
    {
      memberServerImageInstanceNo: z.string().describe("Member server image instance number to query"),
    },
    async (params) => {
      return client.request("/vserver/v2/getMemberServerImageInstanceDetail", params);
    }
  );


  // ─── Image Sharing Permission APIs ─────────────────────────────────────────

  defineTool(
    server,
    "ncloud_add_server_image_sharing",
    "Add sharing permission for a server image to specified accounts",
    {
      serverImageNo: z.string().describe("Server image number to share"),
      targetLoginIdList: z.array(z.string()).min(1).describe("List of target login IDs to grant sharing permission"),
    },
    async (params) => {
      return client.request("/vserver/v2/addServerImageSharingPermission", params);
    }
  );

  defineTool(
    server,
    "ncloud_remove_server_image_sharing",
    "⚠️ DESTRUCTIVE: Remove sharing permission for a server image. Set confirm=true to execute.",
    {
      serverImageNo: z.string().describe("Server image number to remove sharing from"),
      targetLoginIdList: z.array(z.string()).min(1).describe("List of target login IDs to revoke sharing permission"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, ...apiParams } = params;
      const result = await client.request("/vserver/v2/removeServerImageSharingPermission", apiParams);
      return result;
    },
    { destructive: { message: (params) => `⚠️ This will remove sharing permission for ServerImage [${params.serverImageNo}] from accounts [${params.targetLoginIdList.join(", ")}]. Do you want to proceed? (yes/no)\n\nTo execute, call this tool again with confirm=true.` } }
  );

  defineTool(
    server,
    "ncloud_add_member_server_image_sharing",
    "Add sharing permission for a member server image to specified accounts",
    {
      memberServerImageInstanceNo: z.string().describe("Member server image instance number to share"),
      targetLoginIdList: z.array(z.string()).min(1).describe("List of target login IDs to grant sharing permission"),
    },
    async (params) => {
      return client.request("/vserver/v2/addMemberServerImageSharingPermission", params);
    }
  );

  defineTool(
    server,
    "ncloud_set_member_server_image_sharing",
    "Set sharing permission for a member server image (replaces existing permissions)",
    {
      memberServerImageInstanceNo: z.string().describe("Member server image instance number"),
      targetLoginIdList: z.array(z.string()).min(1).describe("List of target login IDs to set as sharing permission (replaces existing)"),
    },
    async (params) => {
      return client.request("/vserver/v2/setMemberServerImageSharingPermission", params);
    }
  );

  defineTool(
    server,
    "ncloud_remove_member_server_image_sharing",
    "⚠️ DESTRUCTIVE: Remove sharing permission for a member server image. Set confirm=true to execute.",
    {
      memberServerImageInstanceNo: z.string().describe("Member server image instance number to remove sharing from"),
      targetLoginIdList: z.array(z.string()).min(1).describe("List of target login IDs to revoke sharing permission"),
      confirm: z.boolean().optional().default(false).describe("Must be true to actually execute the destructive operation"),
    },
    async (params) => {
      const { confirm, ...apiParams } = params;
      const result = await client.request("/vserver/v2/removeMemberServerImageSharingPermission", apiParams);
      return result;
    },
    { destructive: { message: (params) => `⚠️ This will remove sharing permission for MemberServerImage [${params.memberServerImageInstanceNo}] from accounts [${params.targetLoginIdList.join(", ")}]. Do you want to proceed? (yes/no)\n\nTo execute, call this tool again with confirm=true.` } }
  );

}

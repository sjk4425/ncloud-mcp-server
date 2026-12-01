import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NcloudClient } from "../client/ncloud-client.js";
import { defineTool } from "./_tool.js";
import { reqField } from "./_zod.js";
import { L } from "./_messages.js";

/**
 * Sub Account API v1 — 역할(Role) 관리 도구 (민간존·금융존).
 *
 * 공식 가이드 https://api.ncloud-docs.com/docs/management-subaccount 의 역할 섹션(2026-11-24 판)을 1:1 로 감싼다.
 * 금융존 개요(api-fin …/management-subaccount)도 같은 21개 역할 오퍼레이션을 싣는다. 공공존은 v2 모듈
 * (governance-sub-account-v2.ts)을 쓰며 도구 이름을 맞췄다 — 다만 식별자는 v1 규격 `roleNo`.
 *
 * `registerSubAccountTools` 가 호출한다(registry 에 따로 등록하지 않음).
 *
 * 등록하지 않은 것: 역할(Server, Service) 적용 대상 추가·삭제. 개요 표의 두 행이 Account 페이지
 * (attachentitytorole / detachentityfromrole)로 연결되고, 그 페이지는 Account 필드(isMyAccount·accountName·loginId)만
 * 정의한다 — Server/Service 요청 형식이 문서에 없어 만들지 않는다(2026-12-01 확인).
 */

const ROLE_NO = (what = "Role ID (roleNo; see ncloud_list_roles)") => z.string(reqField("roleNo")).describe(what);
const enc = encodeURIComponent;
const rolePath = (roleNo: string) => `/api/v1/roles/${enc(roleNo)}`;

const SESSION_EXPIRATION = z.union([z.literal(600), z.literal(1800), z.literal(3600), z.literal(10800)]);

const policyIdListSchema = z
  .array(z.string())
  .min(1, { message: L({ ko: "policyIdList는 최소 1개 이상의 정책 ID를 포함해야 합니다.", en: "policyIdList must contain at least one policy ID." }) })
  .describe("Policy IDs (policyId from ncloud_list_policies)");

/** 가이드 updaterole: 3~100자, 한글·영문 대소문자·일본어·'.', '_', '-', 첫 글자는 한글·영문·일본어. */
const ROLE_NAME_RE = /^[A-Za-z가-힣ぁ-んァ-ヶ一-龯][A-Za-z0-9가-힣ぁ-んァ-ヶ一-龯._-]{2,99}$/u;

/** 가이드 switchable-role: 설명 0~300 바이트. */
const bytesMax = (field: string, max: number) =>
  z.string().refine((s) => Buffer.byteLength(s, "utf8") <= max, { message: `${field} must be at most ${max} bytes` });

const DISABLE_WARNING =
  "Deactivating a role has side effects: a Server role's access key stops working, an Account role logs out switched sub accounts and expires their STS credentials, and applications using a Service role may break. Roles created by Ncloud Single Sign-On must be changed there.";

export function registerRoleManagementTools(server: McpServer, client: NcloudClient): void {
  // ─── 조회 · 수정 ──────────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_get_role_detail",
    "Get an IAM role (GET /api/v1/roles/{roleNo}): type, session expiration, active flag, last use, the attached policies (policyId, policyName, policyType) and its entities (targets).",
    { roleNo: ROLE_NO() },
    async (params) => client.requestRaw("GET", rolePath(params.roleNo))
  );

  defineTool(
    server,
    "ncloud_update_role",
    "Update an IAM role's name, description or (Account roles) session expiration (PUT /api/v1/roles/{roleNo}). The API replaces the whole role: it requires roleType (which cannot change) and rejects a missing roleName, so this tool reads the current role and keeps every value you do not pass.",
    {
      roleNo: ROLE_NO(),
      roleName: z.string().regex(ROLE_NAME_RE, {
        message: L({
          ko: "잘못된 파라미터: roleName 은 3~100자의 한글·영문·일본어·숫자·'.', '_', '-' 이며 첫 글자는 한글·영문·일본어여야 합니다.",
          en: "Invalid parameter: roleName must be 3-100 chars of Korean/English/Japanese letters, digits, '.', '_', '-', starting with a letter.",
        }),
      }).optional().describe("New role name (3-100 chars; Korean/English/Japanese letters, digits, '.', '_', '-'; starts with a letter)"),
      descCont: bytesMax("descCont", 300).optional().describe("New description (0-300 bytes)"),
      sessionExpirationSec: SESSION_EXPIRATION.optional().describe("Session expiration in seconds (600 | 1800 | 3600 | 10800). Account roles only — required by the API for them; this tool keeps the current value when omitted"),
      roleType: z.enum(["Server", "Account", "Service"]).optional().describe("Current role type (cannot be changed). Omit to have it read from the role"),
    },
    async (params) => {
      // 가이드는 roleName·descCont 를 Optional 로 적지만, 2026-12-01 라이브에서 roleName 없이 보내면
      // 이름 규칙 400("문자로 시작하는 3~100자")이 났다 → PUT 은 전체 교체로 보고 현재 값을 채운다.
      const current: any = await client.requestRaw("GET", rolePath(params.roleNo));
      const roleType = params.roleType ?? current?.roleType;
      if (roleType !== "Account" && params.sessionExpirationSec !== undefined) {
        throw new Error(L({
          ko: "잘못된 파라미터: sessionExpirationSec 는 Account 역할에서만 쓸 수 있습니다.",
          en: "Invalid parameter: sessionExpirationSec applies to Account roles only.",
        }));
      }
      const body: Record<string, unknown> = { roleType, roleName: params.roleName ?? current?.roleName };
      const descCont = params.descCont ?? current?.descCont;
      if (descCont !== undefined && descCont !== null) body.descCont = descCont;
      const sessionExpirationSec = params.sessionExpirationSec ?? current?.sessionExpirationSec;
      if (roleType === "Account" && sessionExpirationSec !== undefined && sessionExpirationSec !== null) body.sessionExpirationSec = sessionExpirationSec;
      return client.requestRaw("PUT", rolePath(params.roleNo), undefined, body);
    }
  );

  defineTool(
    server,
    "ncloud_set_role_status",
    `Activate or deactivate an IAM role (PUT /api/v1/roles/{roleNo}/enable?active=). ${DISABLE_WARNING}`,
    {
      roleNo: ROLE_NO(),
      active: z.boolean(reqField("active")).describe("true: activate, false: deactivate"),
    },
    async (params) => client.requestRaw("PUT", `${rolePath(params.roleNo)}/enable`, { active: params.active })
  );

  defineTool(
    server,
    "ncloud_set_roles_status",
    `Activate or deactivate several IAM roles at once (PUT /api/v1/roles?active=, body = array of roleNo). Returns a per-role result. ${DISABLE_WARNING}`,
    {
      roleNoList: z.array(z.string()).min(1, { message: L({ ko: "roleNoList는 최소 1개 이상의 역할 ID를 포함해야 합니다.", en: "roleNoList must contain at least one role ID." }) })
        .describe("Role IDs (roleNo)"),
      active: z.boolean(reqField("active")).describe("true: activate, false: deactivate"),
    },
    // 가이드 예시 본문은 roleNo 문자열 배열 그대로다(표의 이름은 roleNoList).
    async (params) => client.requestRaw("PUT", "/api/v1/roles", { active: params.active }, params.roleNoList)
  );

  // ─── 정책 할당 · 해제 ─────────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_attach_policy_to_role",
    "Attach IAM policies to a role (POST /api/v1/roles/{roleNo}/policies). Returns one result per policy ({success, id, name: addPolicy}). Verify with ncloud_get_role_detail.",
    { roleNo: ROLE_NO(), policyIdList: policyIdListSchema },
    async (params) => client.requestRaw("POST", `${rolePath(params.roleNo)}/policies`, undefined, { policyIdList: params.policyIdList })
  );

  defineTool(
    server,
    "ncloud_detach_policy_from_role",
    "⚠️ Destructive: Detach IAM policies from a role (DELETE /api/v1/roles/{roleNo}/policies, policy IDs in the body). Whatever uses the role loses those permissions immediately. Set confirm=true to execute.",
    { roleNo: ROLE_NO(), policyIdList: policyIdListSchema },
    async (params) => client.requestRaw("DELETE", `${rolePath(params.roleNo)}/policies`, undefined, { policyIdList: params.policyIdList }),
    { destructive: { message: (p) => `⚠️ This will detach policies [${(p.policyIdList ?? []).join(", ")}] from IAM Role [${p.roleNo}].\n\nTo execute, call this tool again with confirm=true.` } }
  );

  // ─── Account 역할 적용 대상 ────────────────────────────────────────────────

  defineTool(
    server,
    "ncloud_get_role_target_account",
    "Get the target account of an Account role (GET /api/v1/roles/{roleNo}/entities/account): isMyAccount, accountName, loginId. A bare {success:true} means no target account (none set yet, or a Server/Service role); the tool adds a note saying so.",
    { roleNo: ROLE_NO("Account role ID (roleNo)") },
    async (params) => {
      const res = await client.requestRaw("GET", `${rolePath(params.roleNo)}/entities/account`);
      // 라이브: 대상이 없거나 Server 역할이면 {success:true} 만 온다 — 빈 결과로 오해하지 않게 안내를 붙인다.
      const hasTarget = res && typeof res === "object" && ["isMyAccount", "accountName", "loginId"].some((k) => k in (res as Record<string, unknown>));
      if (hasTarget) return res;
      return {
        ...(res && typeof res === "object" ? (res as Record<string, unknown>) : {}),
        targetAccount: null,
        note: "No target account is set for this role. Either none has been attached yet (use ncloud_attach_role_account) or it is a Server/Service role, which has no account target.",
      };
    }
  );

  defineTool(
    server,
    "ncloud_attach_role_account",
    "Set the target account of an Account role (POST /api/v1/roles/{roleNo}/entities/account). isMyAccount=true targets the caller's own account; false targets another main account given by accountName + loginId. Account roles only — Server/Service role targets are not documented in the v1 API.",
    {
      roleNo: ROLE_NO("Account role ID (roleNo)"),
      isMyAccount: z.boolean(reqField("isMyAccount")).describe("true: the caller's own account; false: another main account (accountName and loginId required)"),
      accountName: z.string().optional().describe("Owner name of the target main account. Required when isMyAccount=false"),
      loginId: z.string().optional().describe("Login ID of the target main account. Required when isMyAccount=false"),
    },
    async (params) => {
      if (!params.isMyAccount && (!params.accountName || !params.loginId)) {
        throw new Error(L({
          ko: "잘못된 파라미터: isMyAccount=false 이면 accountName 과 loginId 가 필요합니다.",
          en: "Invalid parameter: accountName and loginId are required when isMyAccount=false.",
        }));
      }
      const body: Record<string, unknown> = { isMyAccount: params.isMyAccount };
      if (!params.isMyAccount) {
        body.accountName = params.accountName;
        body.loginId = params.loginId;
      }
      return client.requestRaw("POST", `${rolePath(params.roleNo)}/entities/account`, undefined, body);
    }
  );

  defineTool(
    server,
    "ncloud_detach_role_account",
    "⚠️ Destructive: Remove the target account from an Account role (DELETE /api/v1/roles/{roleNo}/entities/account). Sub accounts can no longer switch into it. Set confirm=true to execute.",
    { roleNo: ROLE_NO("Account role ID (roleNo)") },
    async (params) => client.requestRaw("DELETE", `${rolePath(params.roleNo)}/entities/account`),
    { destructive: { message: (p) => `⚠️ This will remove the target account from IAM Role [${p.roleNo}].\n\nTo execute, call this tool again with confirm=true.` } }
  );

  // ─── 역할 태그 ────────────────────────────────────────────────────────────
  // 가이드 경로 표기는 /api/v1/{roleNo}/tags 이지만 같은 페이지의 요청 예시는 /api/v1/roles/{roleNo}/tags 다 — 예시를 따른다.

  const tagShape = {
    roleNo: ROLE_NO(),
    tagKey: z.string(reqField("tagKey")).min(1).describe("Tag key"),
    tagValue: z.string(reqField("tagValue")).describe("Tag value"),
  };

  defineTool(
    server,
    "ncloud_list_role_tags",
    "List the tags of an IAM role (GET /api/v1/roles/{roleNo}/tags): tagKey, tagValue, tagDisplay.",
    { roleNo: ROLE_NO() },
    async (params) => client.requestRaw("GET", `${rolePath(params.roleNo)}/tags`)
  );

  defineTool(
    server,
    "ncloud_add_role_tag",
    "Add a tag to an IAM role (POST /api/v1/roles/{roleNo}/tags). Key/value rules follow Resource Manager tags.",
    tagShape,
    async (params) => client.requestRaw("POST", `${rolePath(params.roleNo)}/tags`, undefined, { tagKey: params.tagKey, tagValue: params.tagValue })
  );

  defineTool(
    server,
    "ncloud_remove_role_tag",
    "⚠️ Destructive: Remove a tag from an IAM role (DELETE /api/v1/roles/{roleNo}/tags, tagKey + tagValue in the body). Set confirm=true to execute.",
    tagShape,
    async (params) => client.requestRaw("DELETE", `${rolePath(params.roleNo)}/tags`, undefined, { tagKey: params.tagKey, tagValue: params.tagValue }),
    { destructive: { message: (p) => `⚠️ This will remove tag [${p.tagKey}:${p.tagValue}] from IAM Role [${p.roleNo}].\n\nTo execute, call this tool again with confirm=true.` } }
  );

  // ─── 전환 가능 역할 (Sub Account 전용) ─────────────────────────────────────
  // 가이드 switchablerole-*: Sub Account 키로만 호출 가능. 등록 전에 메인 계정이 해당 Sub Account 에 switchRole 정책을 할당해야 한다.

  const SWITCHABLE_NOTE = "Callable only with a Sub Account key.";

  defineTool(
    server,
    "ncloud_list_switchable_roles",
    `List the roles the calling sub account can switch to (GET /api/v1/switchable-roles): roleNo, roleNrn, displayName, description, isCurrentRole. ${SWITCHABLE_NOTE}`,
    {
      searchColumn: z.enum(["nrn", "roleDisplayName"]).optional().describe("Search column"),
      searchWord: z.string().optional().describe("Search keyword"),
    },
    async (params) => {
      const q: Record<string, string> = {};
      if (params.searchColumn) q.searchColumn = params.searchColumn;
      if (params.searchWord) q.searchWord = params.searchWord;
      return client.requestRaw("GET", "/api/v1/switchable-roles", q);
    }
  );

  // 가이드는 등록 3~30자, 수정 2~30자로 적혀 있으나 등록된 이름은 늘 3자 이상이고 공공존 v2 도 3~30자라 3~30자로 통일한다.
  const switchableShape = {
    roleNrn: z.string(reqField("roleNrn")).describe("NRN of the Account role, as given by the main account"),
    displayName: z.string(reqField("displayName")).min(3).max(30).describe("Display name (3-30 chars)"),
    description: bytesMax("description", 300).optional().describe("Description (0-300 bytes)"),
  };

  defineTool(
    server,
    "ncloud_register_switchable_role",
    `Register an Account role the sub account can switch to (POST /api/v1/switchable-roles). The main account must first assign the sub account a switchRole policy. ${SWITCHABLE_NOTE}`,
    switchableShape,
    async (params) => client.requestRaw("POST", "/api/v1/switchable-roles", undefined, params)
  );

  defineTool(
    server,
    "ncloud_update_switchable_role",
    `Change the display name or description of a registered switchable role (PUT /api/v1/switchable-roles). ${SWITCHABLE_NOTE}`,
    switchableShape,
    async (params) => client.requestRaw("PUT", "/api/v1/switchable-roles", undefined, params)
  );

  defineTool(
    server,
    "ncloud_delete_switchable_roles",
    `⚠️ Destructive: Remove roles from the calling sub account's switchable list (DELETE /api/v1/switchable-roles, body = array of role NRNs). The roles themselves are not deleted. ${SWITCHABLE_NOTE} Set confirm=true to execute.`,
    {
      roleNrns: z.array(z.string()).min(1, { message: L({ ko: "roleNrns는 최소 1개 이상의 NRN을 포함해야 합니다.", en: "roleNrns must contain at least one NRN." }) })
        .describe("Role NRNs to remove from the switchable list"),
    },
    async (params) => client.requestRaw("DELETE", "/api/v1/switchable-roles", undefined, params.roleNrns),
    { destructive: { message: (p) => `⚠️ This will remove [${(p.roleNrns ?? []).join(", ")}] from your switchable roles.\n\nTo execute, call this tool again with confirm=true.` } }
  );
}

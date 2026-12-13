/**
 * KR-1·KR-2 KVM Intel 서버 스펙 판매 종료(2026-12-28) 대응 헬퍼.
 *
 * Ncloud 공지(민간존): 서버 2345 "KR-1, KR-2 Zone KVM Intel 서버 스펙 판매 종료 안내 (2026.12.28)",
 * NKS 2350 "… KVM Intel 서버 스펙 제공 종료 안내 (2026.12.28)". 공지 본문은 자동 수집이 안 돼 제목만 확인했다.
 *
 * 실측(2026-12-09, 민간존 KR-1·KR-2): Intel 은 `s2-g3`·`SVR.VSVR.STAND.C002.M008.G003`, 대응 AMD 는
 * `s2-g3a`·`SVR.VSVR.AMD.STAND.C002.M008.G003`(`.AMD.` 포함). cpuArchitectureType 은 둘 다 X86_64 라 구분에 못 쓴다.
 * GPU 스펙(gp…-g3)에는 AMD 대응이 없다.
 *
 * 생성은 막지 않는다 — 12-28 이후 API 가 거부하는지는 공지 본문 확인 전이라 경고만 붙인다.
 * 사용자가 준 값을 `-g3a` 로 몰래 바꾸지 않는다.
 */

import type { Zone } from "../client/endpoints.js";
import { L } from "./_messages.js";

/** 공지 대상인 KVM Intel 스펙 코드: `<영문><숫자>-g3` 로 끝나고 GPU(`gp…`)가 아닌 것. */
const INTEL_KVM_SPEC = /^(?!gp)[a-z]+\d+-g3$/i;

export const AMD_SPEC_NOTE =
  "KR-1/KR-2 KVM: prefer AMD specs (code ends in -g3a, e.g. s2-g3a, c2-g3a; product code contains .AMD.). " +
  "Intel KVM specs (-g3) end sale on 2026-12-28 (Ncloud notices 2345 / 2350). GPU specs have no AMD equivalent.";

/** 민간존 KR 리전에서 Intel KVM 스펙이면 경고 문구, 아니면 undefined. */
export function intelSpecWarning(
  specCode: string | undefined,
  zone: Zone | undefined,
  regionCode: string | undefined,
  specTool: string
): string | undefined {
  if (!specCode || (zone ?? "pub") !== "pub") return undefined;
  if ((regionCode ?? "KR").toUpperCase() !== "KR") return undefined;
  if (!INTEL_KVM_SPEC.test(specCode)) return undefined;
  const amd = `${specCode}a`;
  return L({
    ko: `⚠️ ${specCode} 는 KVM Intel 스펙입니다. KR-1·KR-2 의 KVM Intel 스펙은 2026-12-28 판매 종료 예정입니다(Ncloud 공지 2345/2350). 대응 AMD 스펙 ${amd} 를 ${specTool} 로 확인해 사용하세요. 이 요청은 입력값 그대로 보냅니다.`,
    en: `⚠️ ${specCode} is a KVM Intel spec. KVM Intel specs in KR-1/KR-2 end sale on 2026-12-28 (Ncloud notices 2345/2350). Use the AMD equivalent ${amd} — check it with ${specTool}. This request is sent as given.`,
  });
}

/** 경고가 있으면 결과에 `warnings` 를 붙인다(객체가 아니면 `{ result, warnings }` 로 감싼다). */
export function withWarnings(result: unknown, warnings: string[]): unknown {
  if (warnings.length === 0) return result;
  if (result && typeof result === "object" && !Array.isArray(result)) return { ...(result as Record<string, unknown>), warnings };
  return { result: result ?? { success: true }, warnings };
}

/** 스펙 목록 항목이 AMD 인지(어느 필드든 `.AMD.` 상품 코드나 `-g3a` 스펙 코드를 담고 있으면 AMD). */
function isAmdItem(item: unknown): boolean {
  const s = JSON.stringify(item ?? "");
  return /\.AMD\./.test(s) || /"[a-z]+\d+-g3a"/i.test(s);
}

export type CpuVendor = "AMD" | "INTEL";

/** 설명 문구용 KVM 스펙 예시. 민간존은 AMD, 공공·금융존은 AMD 스펙 존재를 확인하지 않아 기존 예시를 유지한다. */
export function kvmSpecExample(zone: Zone | undefined, n: 1 | 2 = 2): string {
  const list = (zone ?? "pub") === "pub" ? ["s2-g3a", "c2-g3a"] : ["c2-g3", "s2-g3"];
  return list.slice(0, n).join(", ");
}

/** 민간존 설명에만 붙이는 AMD 안내(앞에 공백 포함). */
export function amdNote(zone: Zone | undefined): string {
  return (zone ?? "pub") === "pub" ? ` ${AMD_SPEC_NOTE}` : "";
}

export const CPU_VENDOR_DESC =
  "Client-side filter by CPU vendor: AMD keeps specs whose product code contains .AMD. (spec code ends in -g3a); INTEL keeps the rest (includes GPU and XEN specs). Omit for the full list.";

/**
 * 응답 안의 스펙 배열을 CPU 제조사로 거른다. `INTEL` 은 "AMD 가 아닌 것"이다(XEN·GPU 포함).
 * 배열을 찾지 못하면 원본을 그대로 돌려준다.
 */
export function filterSpecsByVendor<T>(result: T, vendor: CpuVendor | undefined, listKey?: string): T {
  if (!vendor) return result;
  const keep = (item: unknown) => (vendor === "AMD" ? isAmdItem(item) : !isAmdItem(item));
  if (Array.isArray(result)) return result.filter(keep) as T;
  if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>;
    const key = listKey && Array.isArray(obj[listKey]) ? listKey : Object.keys(obj).find((k) => Array.isArray(obj[k]));
    if (key) {
      const list = (obj[key] as unknown[]).filter(keep);
      const out: Record<string, unknown> = { ...obj, [key]: list };
      if (typeof obj.totalRows === "number") out.totalRows = list.length;
      return out as T;
    }
  }
  return result;
}

import { generateSignature } from "../auth/signature.js";
import { fetchWithTimeout, redactUrl } from "./_timeout.js";
import { getRetryContext } from "./_retry-context.js";
import { messages, ApiFailureDiag } from "./messages.js";

/** 실패 메시지에 실을 요청 맥락 — 어느 호출이 실패했고 게이트웨이가 어떤 ID를 남겼는지. */
interface RequestContext {
  /** `METHOD /path` (쿼리 제외). */
  request: string;
  /** 응답 헤더. mock 응답에는 없을 수 있어 optional. */
  headers?: { get(name: string): string | null } | null;
}

/**
 * 게이트웨이가 콘솔 UI용 HTML을 에러 메시지에 그대로 실어 보내는 경우가 있다 (F-04):
 * `<strong>Please try again in a few minutes.</strong><br><br>It is temporarily unavailable.<br>…`
 * 태그가 토큰을 먹고 모델이 마크다운으로 재출력할 때 깨지므로 평문으로 바꾼다.
 * 태그가 없으면 입력을 그대로 돌려준다(일반 메시지는 건드리지 않는다).
 *
 * 발동 조건은 **알려진 HTML 태그 이름**(2자 이상)으로 좁힌다 — `<A>`처럼 서비스 메시지가
 * 꺾쇠를 다른 뜻으로 쓸 수 있고(예: 플레이스홀더), 그런 메시지를 잘라내면 원문이 사라진다.
 */
const HTML_TRIGGER = /<\/?(br|hr|strong|em|div|span|ul|ol|li|h[1-6]|html|head|body|title|table|tr|td|th|font|small|pre|code)\b[^>]*>/i;
export function stripHtml(text: string): string {
  if (typeof text !== "string" || !HTML_TRIGGER.test(text)) return text;
  const out = text
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

/**
 * 리소스 상태 전이 중(SET/작업 중)이라 400 으로 거절되지만 잠시 뒤 같은 요청이 성공하는 에러 코드
 * (금융존 테스트 E-06, 세 건 모두 10~20초 뒤 동일 요청 재시도로 성공).
 *   1009022 Network ACL is not in operational state · 1100031 The server cannot be controlled by the NCLOUD API
 *   1018005 You must delete all Route information … — 경로 삭제 직후 라우트 테이블이 SET 인 동안에도 나온다
 *     (경로가 실제로 남아 있으면 재시도해도 같은 에러 — 상태 확인 후 재시도).
 *   1000034 … or the VPC status is not operational — VPC 생성 직후(INIT) 조회에서 나고 곧바로 재시도해 성공
 *     (권한 부족과 같은 코드라 재시도해도 계속 나면 권한 문제).
 *   5001130 Config Group in use exists — 연결된 Cache 인스턴스 삭제가 진행 중일 때, 삭제 완료 후 재시도로 성공.
 */
const TRANSIENT_STATE_CODES = new Set([
  "1009022", "1100031", "1018005", "1000034", "5001130",
  // 2026-12-15 사용자 워크스페이스 실측: 작업 진행 중이라 거부 → 작업이 끝나면 같은 요청 성공.
  //   3001008 Server: The storage allocated to the server is being manipulated (스냅샷 작업 중 정지 요청)
  //   1250700 Auto Scaling: scaling action is in progress (스케일링 중 삭제)
  //   1101062 Init Script: the server using it is doing something else (사용 서버 작업 중 삭제)
  "3001008", "1250700", "1101062",
  // Ncloud 표준 표현(v2) errorCode — 문자열이라 숫자 코드와 겹치지 않는다. Cloud DB Serverless 409 ResourceInUse
  //   (복원·콘솔 삭제 진행 중). Conflict 는 상품별 의미가 달라(Serverless: 하위 리소스 남음) 넣지 않는다.
  "ResourceInUse",
]);

/**
 * 상품 조건이 붙는 상태 전이 코드. Global Edge `0032` "현재 Edge 상태는 변경할 수 없습니다"(403)는 엣지 재배포
 * (PUBLISHING, 실측 8~10분) 중의 수정 거부이고 RUNNING 이 된 뒤 같은 요청이 성공한다(2026-12-15 실측).
 * 짧은 숫자 코드라 다른 상품과 겹칠 수 있어 본문 `product` 로 한정한다.
 */
const TRANSIENT_PRODUCT_CODES: Record<string, ReadonlySet<string>> = { "Global Edge": new Set(["0032"]) };

/**
 * analytics 봉투(`{ code, message, result }`)의 업무 검증 코드 하한. CDSS·SES 는 업무 거절도 HTTP 500 으로 주는데
 * (CDSS 10150 동일 스펙·10160 최신 버전, 금융존 테스트) 재시도해도 결과가 같다. 이 대역은 5xx 여도 재시도 가능으로
 * 보지 않는다. 작은 코드(SES INIT 중 500 code 1 등 범용 내부 오류)는 기존대로 상태코드로 판정한다.
 */
const ANALYTICS_BUSINESS_CODE_MIN = 10000;

/**
 * 5xx 로 와도 재시도로 바뀌지 않는 입력 오류 문구. PostgreSQL 은 없는 상품 코드(5001234 "The product code could not be
 * found")를 HTTP 500 으로 돌려준다(민간존 2026-10-30, MySQL 은 같은 코드를 400 으로 준다).
 */
// Billing 2300 "You cannot call the discount API."(HTTP 500)처럼 5xx 로 오는 권한·업무 거부도 재시도로 바뀌지 않는다.
const PERMANENT_MESSAGE = /could not be found|does not exist|is not valid|is invalid|already exists?|cannot call|not authorized|permission denied/i;

/**
 * 작업 진행·상태 전이 문구. 동사를 나열하면(being added|deleted…) `being manipulated` 같은 변형을 놓쳐
 * `being <과거분사>` 로 일반화했다. "in use" 는 "already in use"(이름 중복 등 영구 오류)와 섞여 넣지 않는다.
 */
const TRANSIENT_MESSAGE =
  /try again|temporarily unavailable|잠시 후|일시적|not in operational state|status is not operational|cannot be controlled|being \w+ed\b|in progress|doing something else|is (currently )?busy|진행 ?중|상태는 변경할 수 없습니다/i;

/** 일시적 오류로 보이면 true — 상태코드(429/5xx), 상태 전이 에러 코드, 또는 "잠시 후 다시 시도"·상태 전이 류 문구. */
function looksRetryable(status: number, message: string, code?: string, businessError = false, product?: string): boolean {
  if (status === 429) return true;
  if (code !== undefined && TRANSIENT_STATE_CODES.has(code)) return true;
  if (code !== undefined && product !== undefined && TRANSIENT_PRODUCT_CODES[product]?.has(code)) return true;
  if (status >= 500 && status < 600 && !businessError && !PERMANENT_MESSAGE.test(message)) return true;
  return TRANSIENT_MESSAGE.test(message);
}

/** 테스트 전용 — 재시도 판정 표를 고정한다. */
export const _looksRetryable = looksRetryable;

export interface NcloudClientConfig {
  accessKey: string;
  secretKey: string;
  baseUrl: string;
  regionCode?: string;
}

export interface NcloudApiParams {
  [key: string]: string | number | boolean | string[] | undefined;
}

export class NcloudClient {
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly baseUrl: string;
  private regionCode: string;

  constructor(config: NcloudClientConfig) {
    this.accessKey = config.accessKey;
    this.secretKey = config.secretKey;
    this.baseUrl = config.baseUrl;
    this.regionCode = config.regionCode ?? "KR";
  }

  setRegionCode(regionCode: string): void {
    this.regionCode = regionCode;
  }

  getRegionCode(): string {
    return this.regionCode;
  }

  serializeListParams(params: NcloudApiParams): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          result[`${key}.${i + 1}`] = value[i];
        }
      } else {
        result[key] = String(value);
      }
    }
    return result;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 429 재시도 백오프(ms). Retry-After 헤더가 있으면 우선, 없으면 지수(1s→2s) + jitter. */
  private computeBackoff(attempt: number, retryAfter: string | null): number {
    if (retryAfter) {
      const secs = Number(retryAfter);
      if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    }
    const base = 1000 * Math.pow(2, attempt); // attempt 0 → 1s, attempt 1 → 2s
    return base + Math.random() * 250;
  }

  /**
   * 타임아웃 + 재시도를 적용한 fetch.
   * - 타임아웃: `AbortSignal.timeout`. 초과 시 사용자 친화 메시지로 변환.
   * - 재시도(기본): HTTP 429에만 (요청이 서버 도달 전 거절 — 멱등성 안전). 그 외 상태코드/네트워크 에러는
   *   재시도하지 않는다. Ncloud는 생성/삭제도 GET이 많아 "GET이므로 안전" 가정이 성립하지 않으므로 보수적이다.
   * - 재시도(읽기 전용): 활성 `RetryContext.retryOn5xx`(= `defineTool`이 readOnly 핸들러를 감쌈)이면
   *   조회 호출은 멱등하므로 503·504·네트워크 오류도 429와 동일 백오프로 재시도한다(DESIGN_post-1.4.0 §4).
   * @param buildOptions 시도마다 호출 — 재시도 시 timestamp가 달라지므로 인증 헤더를 매번 재생성해야 한다.
   */
  private async fetchWithRetry(
    urlPath: string,
    buildOptions: () => RequestInit
  ): Promise<Response> {
    const url = `${this.baseUrl}${urlPath}`;
    const maxRetries = 2;
    const retryOn5xx = getRetryContext()?.retryOn5xx === true;
    const debug = process.env.NCLOUD_DEBUG === "1";
    let attempt = 0;
    while (true) {
      let response: Response;
      try {
        response = await fetchWithTimeout(url, buildOptions());
      } catch (err) {
        // 네트워크/타임아웃 오류 — 읽기 전용 호출일 때만 재시도(쓰기는 비멱등 위험 보존).
        if (retryOn5xx && attempt < maxRetries) {
          const delay = this.computeBackoff(attempt, null);
          if (debug) {
            // eslint-disable-next-line no-console
            console.error(`[NCLOUD_DEBUG] 네트워크 오류 — 재시도 ${attempt + 1}/${maxRetries} (${Math.round(delay)}ms 대기): ${redactUrl(url)}`);
          }
          await this.sleep(delay);
          attempt++;
          continue;
        }
        throw err;
      }

      // 429는 항상 재시도. 503·504는 읽기 전용 컨텍스트에서만.
      const retryable =
        response.status === 429 ||
        (retryOn5xx && (response.status === 503 || response.status === 504));
      if (retryable && attempt < maxRetries) {
        const delay = this.computeBackoff(attempt, response.headers?.get("retry-after") ?? null);
        if (debug) {
          // eslint-disable-next-line no-console
          console.error(`[NCLOUD_DEBUG] HTTP ${response.status} — 재시도 ${attempt + 1}/${maxRetries} (${Math.round(delay)}ms 대기): ${redactUrl(url)}`);
        }
        await this.sleep(delay);
        attempt++;
        continue;
      }
      return response;
    }
  }

  /**
   * 비어있지 않은 응답 본문을 파싱하고 에러를 처리한 뒤 래퍼를 해제한다.
   * request / requestRaw 공통. (빈 본문/204 처리는 성공 응답 형태가 달라 호출부에 남긴다.)
   */
  private parseBodyAndHandle(responseText: string, status: number, ok: boolean, ctx?: RequestContext): any {
    let body: any;
    try {
      body = JSON.parse(responseText);
    } catch {
      throw new Error(messages().parseFailure(status, responseText.substring(0, 500)));
    }
    if (!ok || body.error || body.responseError || this.isAnalyticsEnvelopeError(body)) {
      this.handleErrorResponse(status, body, ctx);
    }
    return this.unwrapResponse(body);
  }

  /**
   * 실패 메시지용 진단 정보를 모은다 (F-02). 성공 응답에만 있던 추적 정보(requestId)를
   * 실패 경로에도 싣는다 — 문의·사후 분석에 필요한 것은 실패했을 때의 ID다.
   */
  private buildDiag(
    status: number,
    message: string,
    ctx: RequestContext | undefined,
    details?: string,
    code?: string,
    businessError = false,
    body?: { product?: unknown; traceId?: unknown }
  ): ApiFailureDiag {
    const h = ctx?.headers;
    const product = typeof body?.product === "string" ? body.product : undefined;
    const diag: ApiFailureDiag = {
      status,
      retryable: looksRetryable(status, message, code, businessError, product),
      timestamp: new Date().toISOString(),
    };
    if (ctx?.request) diag.request = ctx.request;
    const requestId = h?.get("x-ncp-apigw-request-id") ?? undefined;
    // Global Edge 등은 본문에도 traceId 를 싣는다 — 헤더가 없을 때 대신 쓴다.
    const traceId = h?.get("x-ncp-trace-id") ?? (typeof body?.traceId === "string" && body.traceId ? body.traceId : undefined);
    if (requestId) diag.requestId = requestId;
    if (traceId) diag.traceId = traceId;
    if (details && details !== message) diag.details = stripHtml(details);
    return diag;
  }

  /**
   * analytics 계열(SES·CDSS 등)은 `{ code, message, result, requestId }` 봉투를 쓰고
   * **`code: 0`이 성공**이다. 그런데 일부 거부는 HTTP 200으로 온다 — 예를 들어 CDSS의
   * `range` 위반은 `200 { code: 3, message: "numPartitions has an error : …", result: null }`이다.
   * `response.ok`만 보면 이런 거부가 정상 결과로 통과해 `isError` 없이 성공처럼 보인다
   * (5차 회차 신규 결함). 같은 계열의 다른 거부는 400/500으로 와서 정상 처리되므로
   * 실패 표시가 응답 형태에 따라 갈리는 상태였다.
   *
   * **의도적으로 좁게 판정한다.** 이 클라이언트는 모든 서비스가 공유하므로, 성급히 넓히면
   * 정상 응답을 에러로 만든다. 그래서 실측된 거부 형태와 정확히 일치할 때만 에러로 올린다:
   *  - `code`가 **숫자**이고 0이 아니다 (`"0000"` 같은 문자열 코드 체계를 건드리지 않는다)
   *  - `message`가 비어있지 않은 문자열이다
   *  - `result`가 명시적으로 `null`/`undefined`다 (데이터를 담아 돌아온 성공 응답을 배제)
   *
   * 따라서 `code`가 0이 아니면서 `result`에 값이 있는 거부는 여전히 통과한다 — 알려진 한계이며,
   * 오탐을 만드는 것보다 낫다고 판단했다.
   */
  private isAnalyticsEnvelopeError(body: any): boolean {
    if (body === null || typeof body !== "object") return false;
    if (typeof body.code !== "number" || body.code === 0) return false;
    if (typeof body.message !== "string" || body.message.length === 0) return false;
    return body.result === null || body.result === undefined;
  }

  private buildAuthHeaders(method: string, url: string): Record<string, string> {
    const timestamp = Date.now().toString();
    const signature = generateSignature({
      method,
      url,
      timestamp,
      accessKey: this.accessKey,
      secretKey: this.secretKey,
    });
    return {
      "x-ncp-apigw-timestamp": timestamp,
      "x-ncp-iam-access-key": this.accessKey,
      "x-ncp-apigw-signature-v2": signature,
    };
  }

  async request(action: string, params?: NcloudApiParams): Promise<any> {
    const serialized = params ? this.serializeListParams(params) : {};
    serialized["responseFormatType"] = "json";
    if (!serialized["regionCode"]) {
      serialized["regionCode"] = this.regionCode;
    }

    const queryString = new URLSearchParams(serialized).toString();
    const urlPath = `${action}?${queryString}`;

    const response = await this.fetchWithRetry(urlPath, () => ({
      method: "GET",
      headers: this.buildAuthHeaders("GET", urlPath),
    }));

    const responseText = await response.text();
    if (!responseText || responseText.trim().length === 0) {
      if (response.ok) {
        return { returnCode: "0", returnMessage: "Success", totalCount: 0 };
      }
      throw new Error(messages().emptyBody(response.status));
    }

    return this.parseBodyAndHandle(responseText, response.status, response.ok, {
      request: `GET ${action}`,
      headers: response.headers ?? null,
    });
  }

  async requestRaw(
    method: string,
    path: string,
    queryParams?: Record<string, string | number | boolean | undefined>,
    body?: unknown,
    opts?: { regionHeader?: boolean }
  ): Promise<any> {
    const upperMethod = method.toUpperCase();
    let urlPath = path;
    if (queryParams && Object.keys(queryParams).length > 0) {
      const normalized: Record<string, string> = {};
      for (const [k, v] of Object.entries(queryParams)) {
        if (v === undefined) continue;
        normalized[k] = String(v);
      }
      if (Object.keys(normalized).length > 0) {
        const queryString = new URLSearchParams(normalized).toString();
        urlPath = `${path}?${queryString}`;
      }
    }

    const serializedBody =
      (upperMethod === "POST" || upperMethod === "PUT" || upperMethod === "DELETE" || upperMethod === "PATCH") &&
      body !== undefined
        ? JSON.stringify(body)
        : undefined;

    const response = await this.fetchWithRetry(urlPath, () => {
      const headers = this.buildAuthHeaders(upperMethod, urlPath);
      headers["Accept"] = "application/json";
      // Certificate Manager 등 일부 서비스는 GET에도 Content-Type 헤더를 명시적으로 요구함
      headers["Content-Type"] = "application/json";
      // Cloud Insight 계열은 x-ncp-region_code 헤더에 의존 (post/put/delete 래퍼에서 사용)
      if (opts?.regionHeader) {
        headers["x-ncp-region_code"] = this.regionCode;
      }
      const fetchOptions: RequestInit = { method: upperMethod, headers };
      if (serializedBody !== undefined) {
        fetchOptions.body = serializedBody;
      }
      return fetchOptions;
    });

    // Debug logging (env: NCLOUD_DEBUG=1)
    if (process.env.NCLOUD_DEBUG === "1") {
      const respHeaders: Record<string, string> = {};
      response.headers.forEach((v, k) => { respHeaders[k] = v; });
      // eslint-disable-next-line no-console
      console.error(`[NCLOUD_DEBUG] ${upperMethod} ${redactUrl(`${this.baseUrl}${urlPath}`)} -> ${response.status}\n  respHeaders: ${JSON.stringify(respHeaders)}`);
    }

    // Handle 204 No Content or empty body
    if (response.status === 204) {
      return { success: true };
    }

    const responseText = await response.text();
    if (!responseText || responseText.trim().length === 0) {
      if (response.ok) {
        return { success: true };
      }
      // 응답 헤더에서 게이트웨이가 남기는 진단 정보를 함께 노출
      const diag: string[] = [];
      const interestingKeys = [
        "x-ncp-apigw-request-id", "x-ncp-trace-id", "x-amzn-trace-id", "x-ncp-apigw-error-code",
        "x-ncp-apigw-error-message", "x-ratelimit-remaining", "server",
        "x-ncp-apigw-deny-source", "www-authenticate", "x-ncp-apigw-status-code",
      ];
      for (const k of interestingKeys) {
        const v = response.headers.get(k);
        if (v) diag.push(`${k}: ${v}`);
      }
      throw new Error(messages().emptyBody(response.status, diag.length > 0 ? diag.join(" | ") : undefined));
    }

    return this.parseBodyAndHandle(responseText, response.status, response.ok, {
      request: `${upperMethod} ${path}`,
      headers: response.headers ?? null,
    });
  }

  /**
   * 바이너리 응답(xlsx·keytab 등)을 받는 호출. JSON 파싱을 시도하지 않는다.
   * - 실패(비 2xx)면 본문이 JSON 에러일 가능성이 높으므로 requestRaw 와 같은 에러 경로로 보낸다.
   * - 성공이면 content-type·크기와, `maxInlineBytes` 이하일 때만 base64 본문을 돌려준다.
   *   `savePath` 가 있으면 파일로 저장하고 base64 는 생략한다(대형 응답이 MCP 응답 한도를 넘지 않도록).
   */
  async requestBinary(
    method: string,
    path: string,
    queryParams?: Record<string, string | number | boolean | undefined>,
    body?: unknown,
    opts?: { regionHeader?: boolean; savePath?: string; maxInlineBytes?: number }
  ): Promise<{ contentType: string; bytes: number; savedTo?: string; base64?: string; note?: string }> {
    const upperMethod = method.toUpperCase();
    let urlPath = path;
    if (queryParams && Object.keys(queryParams).length > 0) {
      const normalized: Record<string, string> = {};
      for (const [k, v] of Object.entries(queryParams)) if (v !== undefined) normalized[k] = String(v);
      if (Object.keys(normalized).length > 0) urlPath = `${path}?${new URLSearchParams(normalized).toString()}`;
    }
    const serializedBody = body !== undefined && upperMethod !== "GET" ? JSON.stringify(body) : undefined;
    const response = await this.fetchWithRetry(urlPath, () => {
      const headers = this.buildAuthHeaders(upperMethod, urlPath);
      headers["Accept"] = "*/*";
      if (serializedBody !== undefined) headers["Content-Type"] = "application/json";
      if (opts?.regionHeader) headers["x-ncp-region_code"] = this.regionCode;
      const fetchOptions: RequestInit = { method: upperMethod, headers };
      if (serializedBody !== undefined) fetchOptions.body = serializedBody;
      return fetchOptions;
    });
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const buf = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      const text = buf.toString("utf8");
      if (text.trim().length === 0) throw new Error(messages().emptyBody(response.status));
      this.parseBodyAndHandle(text, response.status, false, { request: `${upperMethod} ${path}`, headers: response.headers ?? null });
    }
    const out: { contentType: string; bytes: number; savedTo?: string; base64?: string; note?: string } = {
      contentType,
      bytes: buf.byteLength,
    };
    if (opts?.savePath) {
      const fs = await import("node:fs/promises");
      const pathMod = await import("node:path");
      await fs.mkdir(pathMod.dirname(opts.savePath), { recursive: true });
      await fs.writeFile(opts.savePath, buf);
      out.savedTo = opts.savePath;
      return out;
    }
    const maxInline = opts?.maxInlineBytes ?? 256 * 1024;
    if (buf.byteLength <= maxInline) {
      out.base64 = buf.toString("base64");
    } else {
      out.note = `Response is ${buf.byteLength} bytes (> ${maxInline}); call again with savePath to write it to a file.`;
    }
    return out;
  }

  // post/put/delete 는 requestRaw 위의 얇은 래퍼.
  // 기존 동작 보존: Cloud Insight 계열이 의존하는 x-ncp-region_code 헤더를 유지(regionHeader: true).
  // 200/201 + 빈 본문도 requestRaw 가 { success: true } 로 안전 처리한다(과거 .json() 직접 호출 버그 수정).
  async postRequest(path: string, body: unknown): Promise<any> {
    return this.requestRaw("POST", path, undefined, body, { regionHeader: true });
  }

  async putRequest(path: string, body: unknown): Promise<any> {
    return this.requestRaw("PUT", path, undefined, body, { regionHeader: true });
  }

  async deleteRequest(path: string, body?: unknown): Promise<any> {
    return this.requestRaw("DELETE", path, undefined, body, { regionHeader: true });
  }

  private unwrapResponse(body: any): any {
    const keys = Object.keys(body);
    if (keys.length === 1 && keys[0].endsWith("Response")) {
      return body[keys[0]];
    }
    return body;
  }

  private handleErrorResponse(status: number, body: any, ctx?: RequestContext): never {
    const msg = messages();
    // 모든 분기 공통: HTML 제거(F-04) + 진단 정보 부착(F-02).
    const raise = (code: unknown, rawMessage: unknown, details?: unknown, businessError = false): never => {
      const message = stripHtml(String(rawMessage ?? ""));
      // 코드 필드가 없는 본문(예: Outbound Mailer 403 { error: { message } })은 "undefined" 대신 줄 생략(E-08).
      const codeText = code === undefined || code === null || code === "" ? undefined : String(code);
      const diag = this.buildDiag(status, message, ctx, typeof details === "string" ? details : undefined, codeText, businessError, body);
      throw new Error(msg.apiFailure(codeText, message, diag));
    };

    // Format 1: API Gateway error — { error: { errorCode, message, details? } }
    // (body.error가 문자열인 REST/Spring식 응답과 구분: 객체일 때만 이 분기)
    if (body.error && typeof body.error === "object") {
      const { errorCode, message, details } = body.error;
      // Ncloud 표준 표현(v2) 에러는 `detail`(단수)·`fieldErrors[{field,message}]` 를 쓴다(api-call-std-errorhandling,
      //   공공존 2026-10-22 Global DNS/Sub Account/SSO v2). 기존 `details` 가 없을 때만 보충 — 기존 본문은 그대로.
      const extra: string[] = [];
      if (typeof body.error.detail === "string" && body.error.detail) extra.push(body.error.detail);
      if (Array.isArray(body.error.fieldErrors) && body.error.fieldErrors.length) {
        extra.push(body.error.fieldErrors.map((f: any) => `${f?.field ?? "?"}: ${f?.message ?? ""}`).join("; "));
      }
      // GTM 등: 05X000 "Invalid value" 의 실제 사유는 error.moreInfo.validationInfo[{fieldPath, msg}] 에만 있다
      //   (2026-11-18 민간존 실측 — 예: resourceGroups: need all detail id). 없으면 메시지가 "Invalid value." 뿐이다.
      const vinfo = body.error.moreInfo?.validationInfo;
      if (Array.isArray(vinfo) && vinfo.length) {
        extra.push(vinfo.map((v: any) => `${v?.fieldPath ?? "?"}: ${v?.msg ?? ""}`).join("; "));
      }
      return raise(errorCode, message, details ?? (extra.length ? extra.join(" | ") : undefined));
    }

    // Format 1b: Ncloud 표준 표현(v2) 배치 실패 — { failures: { "<요청 index>": { errorCode, message, detail? } } } (error 키 없음).
    if (body.failures && typeof body.failures === "object" && !Array.isArray(body.failures)) {
      const entries = Object.entries(body.failures as Record<string, any>);
      if (entries.length) {
        const summary = entries
          .map(([i, f]) => `[${i}] ${f?.errorCode ?? ""} ${f?.message ?? ""}${f?.detail ? ` (${f.detail})` : ""}`.trim())
          .join("; ");
        const first = entries[0][1];
        return raise(first?.errorCode, `Batch request failed for ${entries.length} item(s): ${summary}`);
      }
    }

    // Format 2: Service-level error — { responseError: { returnCode, returnMessage } }
    if (body.responseError) {
      const { returnCode, returnMessage } = body.responseError;
      return raise(returnCode, returnMessage);
    }

    // Format 3: analytics 계열 봉투 — { code, message, result }. `code`가 서비스 에러 코드다.
    // Format 4보다 먼저 둔다: 아래 분기는 코드가 없으면 HTTP status를 쓰는데, 이 계열은
    // HTTP 200으로 오는 거부가 있어 "에러 코드: 200"이라는 오해를 부른다.
    if (this.isAnalyticsEnvelopeError(body)) {
      return raise(String(body.code), body.message, undefined, body.code >= ANALYTICS_BUSINESS_CODE_MIN);
    }

    // Format 4: REST/Spring식 플랫 에러 — { message, (statusCode|status|error) }
    // NKS 계열(예: /vnks/v2/addon-configs)이 이 형태. body.error가 문자열("Bad Request")이라
    // Format 1에서 객체로 구조분해하면 errorCode/message가 undefined가 되던 문제를 여기서 처리한다.
    // Global Edge 는 `{ traceId, path, product, status, code: "0040", message }` — 문자열 `code` 가 서비스 에러 코드다
    // (숫자 code 는 위 Format 3). 예전에는 status(400) 를 코드로 써서 "0040"·"0032" 가 사라졌다(2026-12-15 보고).
    if (typeof body.message === "string" && body.message.length > 0) {
      const code =
        typeof body.code === "string" && body.code
          ? body.code
          : body.statusCode ?? body.status ?? (typeof body.error === "string" ? body.error : status);
      return raise(code, body.message);
    }

    // HTTP status code based error
    const knownMessage = msg.httpStatus[status];
    if (knownMessage) {
      throw new Error(knownMessage);
    }

    // 문서에 형식이 없는 본문(예: Container Registry 백엔드 오류)에도 trace ID·재시도 여부를 붙인다(금융존 테스트).
    const raw = JSON.stringify(body);
    throw new Error(msg.unknownStatus(status, raw, this.buildDiag(status, raw, ctx)));
  }
}

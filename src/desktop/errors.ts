/**
 * 错误分类单点（C2）
 *
 * 背景：失败文案散落在 updater / audioProviders / desktopControl 三处，各自拼字符串，
 * 结果是同一个「没配置 / 网络不通 / 校验不过」在三处措辞不同，也没法统一判断「能不能重试」。
 *
 * 设计约束：
 * - **不改原文**：分类只补 code / hint / retryable，message 始终是底层原文，
 *   避免把可验证的真实失败（HTTP 500 的响应体、sha256 实际值）替换成笼统的"操作失败"。
 * - 判定只用标记词，不读网络状态、不看调用栈，可复算、可被门禁断言。
 * - 拿不准就落 unknown，且 retryable=false：宁可让用户重试一次失败，也不谎称"再试就好"。
 */

export type ErrorCode =
  | 'not-configured'
  | 'unauthorized'
  | 'rate-limit'
  | 'timeout'
  | 'network'
  | 'http'
  | 'checksum'
  | 'parse'
  | 'not-found'
  | 'needs-foreground'
  | 'unknown';

export interface ClassifiedError {
  code: ErrorCode;
  /** 底层原文，不做改写 */
  message: string;
  /** 给出可执行的下一步；给不出时为空串，不编造 */
  hint: string;
  /** 原样重试是否可能成功 */
  retryable: boolean;
}

/** 统一取错误文本：三种模块原来各写一遍 `(err as Error).message`，取不到时结果不一致 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return String((error as { message: string }).message);
  }
  return String(error);
}

interface Rule {
  code: ErrorCode;
  test: RegExp;
  hint: string;
  retryable: boolean;
}

/** 判定顺序即优先级：越具体的放前面，避免「HTTP 429 超时」被宽泛规则先吃掉 */
const RULES: Rule[] = [
  {
    code: 'not-configured',
    test: /未配置|没有配置|not configured|缺少\s*(api\s*key|密钥|令牌|token)/i,
    hint: '到「设置 → 接口」填好地址与密钥后再试',
    retryable: false,
  },
  {
    code: 'needs-foreground',
    test: /NEEDS_FOREGROUND|后台静默模式/,
    hint: '在设置里临时切到「允许前台」后重试',
    retryable: false,
  },
  {
    code: 'unauthorized',
    test: /HTTP\s*(401|403)|未授权|unauthorized|invalid\s*api[\s_-]*key|密钥无效/i,
    hint: '检查密钥是否正确、是否有该接口的权限',
    retryable: false,
  },
  {
    code: 'rate-limit',
    test: /HTTP\s*429|rate[\s_-]*limit|限流|频率(过高|超限)/i,
    hint: '等一会儿再试，或降低并发',
    retryable: true,
  },
  {
    code: 'timeout',
    test: /ETIMEDOUT|ESOCKETTIMEDOUT|timeout|超时|aborted|AbortError/i,
    hint: '网络较慢或服务无响应，可原样重试',
    retryable: true,
  },
  {
    code: 'network',
    test: /ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed|网络|连不上|连接被拒绝/i,
    hint: '检查网络与代理，确认服务地址可达',
    retryable: true,
  },
  {
    code: 'checksum',
    test: /sha256|校验不通过|校验失败/i,
    hint: '文件在传输中损坏或被替换，重新下载一次',
    retryable: true,
  },
  {
    code: 'http',
    test: /HTTP\s*5\d\d|HTTP\s*\d{3}|接口返回\s*\d{3}/i,
    hint: '服务端返回了错误码，按原文提示处理后再试',
    retryable: true,
  },
  {
    code: 'parse',
    test: /不是\s*JSON|JSON|解析失败|Unexpected token|响应格式/i,
    hint: '接口返回的不是预期结构，检查服务是否支持该协议',
    retryable: false,
  },
  {
    code: 'not-found',
    test: /404|没有可下载|不存在|not found|缺少.{0,6}包/i,
    hint: '目标资源不存在，确认发布/配置里确实提供了它',
    retryable: false,
  },
];

export function classifyError(error: unknown): ClassifiedError {
  const message = errorText(error);
  for (const rule of RULES) {
    if (rule.test.test(message)) {
      return { code: rule.code, message, hint: rule.hint, retryable: rule.retryable };
    }
  }
  return { code: 'unknown', message, hint: '', retryable: false };
}

/** 给 UI 用的一行文案：原文 + （可执行提示）；没有提示时只给原文，不硬凑 */
export function errorWithHint(error: unknown): string {
  const { message, hint } = classifyError(error);
  return hint ? `${message}（${hint}）` : message;
}

import fs from 'node:fs';
import path from 'node:path';
import { TosClient as TOSClient } from '@volcengine/tos-sdk';

const MAX_VIDEO_SIZE = 200 * 1024 * 1024;
const TOS_URL_EXPIRES = 24 * 60 * 60;
const tosCache = new Map<string, string>();
const happywanCache = new Map<string, string>();

interface VideoFileInfo {
  fileName: string;
  extension: '.mp4' | '.mov';
  cacheKey: string;
}

function validateVideoFile(filePath: string): VideoFileInfo {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('视频文件不存在');
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('视频路径不是文件');
  const extension = path.extname(filePath).toLowerCase();
  if (extension !== '.mp4' && extension !== '.mov') throw new Error('仅支持 mp4/mov 视频');
  if (stat.size > MAX_VIDEO_SIZE) throw new Error('视频文件不能超过 200MB');
  return {
    fileName: path.basename(filePath),
    extension,
    cacheKey: `${path.resolve(filePath)}:${stat.size}:${stat.mtimeMs}`,
  };
}

function safeFileName(fileName: string, extension: '.mp4' | '.mov'): string {
  const safe = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return safe || `video${extension}`;
}

export async function uploadTosVideo(
  filePath: string,
  cfg: {
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    accessKeySecret: string;
    region: string;
    prefix: string;
  },
): Promise<string> {
  const file = validateVideoFile(filePath);
  if (![cfg.endpoint, cfg.bucket, cfg.accessKeyId, cfg.accessKeySecret, cfg.region].every((value) => String(value || '').trim())) {
    throw new Error('请在设置 → 模型接入 → 素材存储配置 TOS');
  }
  const cacheKey = `${cfg.endpoint}:${cfg.bucket}:${cfg.accessKeyId}:${cfg.prefix}:${file.cacheKey}`;
  const cached = tosCache.get(cacheKey);
  if (cached) return cached;

  const secure = !/^http:\/\//i.test(cfg.endpoint);
  const loopbackEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost)(?::\d+)?\/?$/i.test(cfg.endpoint);
  const endpoint = cfg.endpoint.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const client = new TOSClient({
    endpoint,
    bucket: cfg.bucket,
    accessKeyId: cfg.accessKeyId,
    accessKeySecret: cfg.accessKeySecret,
    region: cfg.region,
    secure,
    forcePathStyle: loopbackEndpoint,
  });
  const key = `${cfg.prefix}${Date.now()}-${safeFileName(file.fileName, file.extension)}`;
  const input = { bucket: cfg.bucket, key, filePath };

  // 公开 SDK 的部分版本将该方法命名为 putObjectFromFile。
  const fileUploadClient = client as unknown as {
    putObjectFile?: (input: { bucket: string; key: string; filePath: string }) => Promise<unknown>;
  };
  if (typeof fileUploadClient.putObjectFile === 'function') await fileUploadClient.putObjectFile(input);
  else await client.putObjectFromFile(input);

  const signedUrl = client.getPreSignedUrl({
    bucket: cfg.bucket,
    key,
    method: 'GET',
    expires: TOS_URL_EXPIRES,
    ...(loopbackEndpoint ? { isCustomDomain: true } : {}),
  });
  const httpsUrl = signedUrl.replace(/^http:\/\//i, secure ? 'https://' : 'http://');
  const loopback = /^http:\/\/(?:[a-z0-9-]+\.)?(127\.0\.0\.1|localhost)(?::\d+)?\//i.test(httpsUrl);
  if (!httpsUrl.toLowerCase().startsWith('https://') && !loopback) throw new Error('TOS 签名地址必须使用 HTTPS');
  tosCache.set(cacheKey, httpsUrl);
  return httpsUrl;
}

const happywanPolicyFields = [
  'upload_host',
  'upload_dir',
  'oss_access_key_id',
  'signature',
  'policy',
  'x_oss_object_acl',
  'x_oss_forbid_overwrite',
] as const;

type HappywanUploadPolicy = Record<(typeof happywanPolicyFields)[number], string>;

export async function uploadHappywanVideo(
  filePath: string,
  options: {
    apiKey: string;
    model: string;
    region?: string;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  },
): Promise<string> {
  const file = validateVideoFile(filePath);
  if (!options.apiKey.trim()) throw new Error('未配置 HappyWan API Key');
  if (!options.model.trim()) throw new Error('未配置 HappyWan 模型');
  const international = String(options.region || '').toLowerCase().includes('ap-southeast-1');
  const cacheKey = `${options.model}:${international}:${file.cacheKey}`;
  const cached = happywanCache.get(cacheKey);
  if (cached) return cached;

  const fetchImpl = options.fetchImpl || fetch;
  const host = international ? 'dashscope-intl.aliyuncs.com' : 'dashscope.aliyuncs.com';
  const policyEndpoint = process.env.MCODEX_DASHSCOPE_UPLOAD_URL?.trim() || `https://${host}/api/v1/uploads`;
  const policyUrl = new URL(policyEndpoint);
  policyUrl.searchParams.set('model_name', options.model);
  policyUrl.searchParams.set('file_name', file.fileName);
  const policyResponse = await fetchImpl(policyUrl.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${options.apiKey}` },
  });
  if (!policyResponse.ok) throw new Error(`百炼上传策略获取失败（${policyResponse.status}）`);
  const policyBody = (await policyResponse.json()) as { data?: Partial<HappywanUploadPolicy> };
  const data = policyBody.data;
  if (!data || happywanPolicyFields.some((field) => typeof data[field] !== 'string' || !data[field])) {
    throw new Error('百炼上传策略响应缺少必要字段');
  }
  const policy = data as HappywanUploadPolicy;
  const objectKey = `${policy.upload_dir}/${file.fileName}`;
  const form = new FormData();
  form.append('OSSAccessKeyId', policy.oss_access_key_id);
  form.append('Signature', policy.signature);
  form.append('policy', policy.policy);
  form.append('x-oss-object-acl', policy.x_oss_object_acl);
  form.append('x-oss-forbid-overwrite', policy.x_oss_forbid_overwrite);
  form.append('key', objectKey);
  form.append('success_action_status', '200');
  // 官方接口要求文件字段最后添加。
  form.append(
    'file',
    new Blob([fs.readFileSync(filePath)], { type: file.extension === '.mp4' ? 'video/mp4' : 'video/quicktime' }),
    file.fileName,
  );
  const uploadResponse = await fetchImpl(policy.upload_host, { method: 'POST', body: form });
  if (!uploadResponse.ok) throw new Error(`百炼临时 OSS 上传失败（${uploadResponse.status}）`);

  const ossUrl = `oss://${objectKey}`;
  happywanCache.set(cacheKey, ossUrl);
  return ossUrl;
}

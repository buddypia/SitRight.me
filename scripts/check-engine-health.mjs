#!/usr/bin/env node
/**
 * 姿勢エンジンの起動失敗が増えていないかを Workers Analytics Engine で調べる。
 * 基準を超えたら終了コード 1 で終わる（定期実行の失敗通知で気づくため）。
 *
 * 公開リポジトリの Actions ログは誰でも読めるので、件数や API の応答本文は出さず、割合だけを出す。
 *
 * Usage:
 *   npm run check:engine-health
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { queryAnalyticsEngine, resolveCredentials } from './cf-analytics.mjs';

export const LOOKBACK_DAYS = 7;
export const MAX_FAILURE_RATE = 0.1;
/** 訪問者が少ない週に 1〜2 人の失敗だけで通知しないための下限 */
export const MIN_FAILED_SESSIONS = 5;

/** 1 セッションの中で何度再試行しても 1 と数える（blob7 = sessionId） */
export const ENGINE_HEALTH_SQL = `
  SELECT blob1 AS event, COUNT(DISTINCT blob7) AS sessions
  FROM sitright_telemetry
  WHERE timestamp > NOW() - INTERVAL '${LOOKBACK_DAYS}' DAY
    AND blob7 != ''
    AND (blob1 = 'model_loaded' OR (blob1 = 'error' AND blob3 = 'vision_init_failed'))
  GROUP BY event
`;

/** @param {{ event: string, sessions: number | string }[]} rows */
export function evaluateEngineHealth(rows) {
  const sessions = (event) => Number(rows.find((r) => r.event === event)?.sessions ?? 0);
  const failed = sessions('error');
  const total = failed + sessions('model_loaded');
  const failureRate = total === 0 ? 0 : failed / total;
  return {
    hasData: total > 0,
    failureRate,
    healthy: failed < MIN_FAILED_SESSIONS || failureRate <= MAX_FAILURE_RATE,
  };
}

async function main() {
  const { token, accountId } = await resolveCredentials();
  if (!token || !accountId) {
    console.error('CLOUDFLARE_API_TOKEN と CLOUDFLARE_ACCOUNT_ID が必要です（docs/ANALYTICS.md）。');
    return 1;
  }
  const result = await queryAnalyticsEngine(token, accountId, 'sitright_telemetry', ENGINE_HEALTH_SQL);
  if (!Array.isArray(result?.data)) {
    const status = /^HTTP \d+/.exec(result?.error ?? '')?.[0] ?? 'no response';
    console.error(`Analytics Engine に問い合わせできませんでした（${status}）。トークンの権限と期限を確認してください。`);
    return 1;
  }
  const { hasData, failureRate, healthy } = evaluateEngineHealth(result.data);
  if (!hasData) {
    console.log(`直近 ${LOOKBACK_DAYS} 日間の起動記録がありません。`);
    return 0;
  }
  const rate = `${(failureRate * 100).toFixed(1)}%`;
  if (healthy) {
    console.log(`OK: 姿勢エンジンの起動失敗率は ${rate} です。`);
    return 0;
  }
  console.error(
    `姿勢エンジンの起動失敗率が ${rate} で、基準の ${MAX_FAILURE_RATE * 100}% を超えています。` +
      '内訳は手元で npm run analytics を実行して確認してください。'
  );
  return 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) process.exitCode = await main();

/** Network Information API のうち使う部分。Safari と Firefox には無い */
export interface ConnectionInfo {
  saveData?: boolean;
  effectiveType?: string;
}

const SLOW_TYPES = new Set(['slow-2g', '2g', '3g']);

/**
 * データ節約モード、または実効 3G 以下か。判定できないブラウザでは false（従来どおり扱う）
 */
export function isConstrainedConnection(
  connection: ConnectionInfo | undefined = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { connection?: ConnectionInfo }).connection
    : undefined
): boolean {
  if (!connection) return false;
  return (
    connection.saveData === true ||
    SLOW_TYPES.has(connection.effectiveType ?? '')
  );
}

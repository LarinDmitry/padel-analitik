// Гомография: нормализованный DLT (Хартли), МНК для > 4 точек через собственный вектор A^T A.

/** нормализующее преобразование: центр в 0, среднее расстояние sqrt(2) */
function normT(pts) {
  const n = pts.length;
  let cx = 0, cy = 0;
  for (const [x, y] of pts) { cx += x; cy += y; }
  cx /= n; cy /= n;
  let d = 0;
  for (const [x, y] of pts) d += Math.hypot(x - cx, y - cy);
  d /= n;
  const s = d > 1e-12 ? Math.SQRT2 / d : 1;
  return [[s, 0, -s * cx], [0, s, -s * cy], [0, 0, 1]];
}

export function mul3(a, b) {
  const r = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) r[i][j] += a[i][k] * b[k][j];
  return r;
}

export function inv3(m) {
  const [[a, b, c], [d, e, f], [g, hh, i]] = m;
  const A = e * i - f * hh, B = -(d * i - f * g), C = d * hh - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) return null;
  return [
    [A / det, -(b * i - c * hh) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * hh - b * g) / det, (a * e - b * d) / det],
  ];
}

export function applyH(H, x, y) {
  const w = H[2][0] * x + H[2][1] * y + H[2][2];
  return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
}

/** собственные значения/векторы симметричной матрицы (метод Якоби) */
function jacobiEigen(S) {
  const n = S.length;
  const a = S.map((r) => r.slice());
  const v = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off < 1e-22) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(a[p][q]) < 1e-30) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return { values: a.map((r, i) => r[i]), vectors: v };
}

/** точки почти на одной прямой? (по отношению сингулярных значений ковариации) */
export function nearlyCollinear(pts) {
  if (pts.length < 3) return true;
  const n = pts.length;
  let cx = 0, cy = 0;
  for (const [x, y] of pts) { cx += x; cy += y; }
  cx /= n; cy /= n;
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of pts) { sxx += (x - cx) ** 2; syy += (y - cy) ** 2; sxy += (x - cx) * (y - cy); }
  const tr = sxx + syy, det = sxx * syy - sxy * sxy;
  const disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
  const l1 = tr / 2 + disc, l2 = tr / 2 - disc;
  return l1 <= 0 || l2 / l1 < 1e-3;
}

/**
 * src -> dst, оба массива [[x,y],...], n >= 4.
 * Возвращает H (3x3, H[2][2] = 1) или null.
 */
export function computeHomography(src, dst) {
  const n = src.length;
  if (n < 4 || dst.length !== n) return null;
  if (nearlyCollinear(src) || nearlyCollinear(dst)) return null;
  const Ts = normT(src), Td = normT(dst);
  const ns = src.map(([x, y]) => applyH(Ts, x, y));
  const nd = dst.map(([x, y]) => applyH(Td, x, y));
  // A^T A (9x9)
  const ata = Array.from({ length: 9 }, () => new Array(9).fill(0));
  const addRow = (r) => { for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) ata[i][j] += r[i] * r[j]; };
  for (let k = 0; k < n; k++) {
    const [x, y] = ns[k], [u, v] = nd[k];
    addRow([-x, -y, -1, 0, 0, 0, u * x, u * y, u]);
    addRow([0, 0, 0, -x, -y, -1, v * x, v * y, v]);
  }
  const { values, vectors } = jacobiEigen(ata);
  let mi = 0;
  for (let i = 1; i < 9; i++) if (values[i] < values[mi]) mi = i;
  const hv = vectors.map((r) => r[mi]);
  const Hn = [hv.slice(0, 3), hv.slice(3, 6), hv.slice(6, 9)];
  const TdInv = inv3(Td);
  if (!TdInv) return null;
  let H = mul3(mul3(TdInv, Hn), Ts);
  const s = H[2][2];
  if (Math.abs(s) < 1e-12) return null;
  H = H.map((r) => r.map((v) => v / s));
  return H;
}

/** средняя ошибка репроекции (в единицах dst) */
export function reprojError(H, src, dst) {
  let e = 0;
  for (let i = 0; i < src.length; i++) {
    const [u, v] = applyH(H, src[i][0], src[i][1]);
    e += Math.hypot(u - dst[i][0], v - dst[i][1]);
  }
  return e / src.length;
}

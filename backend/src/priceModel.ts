import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SURVEY_CSV_PATH = path.join(__dirname, '..', 'data', 'survey_rates.csv');

const CATEGORIES = [
  'Carpenter',
  'Plumber',
  'Electrician',
  'Painter',
  'AC Technician',
  'Mason',
  'Repair & Maintenance',
] as const;

const HIGH_COST_KEYWORDS = ['install', 'rewinding', 'gas', 'full', 'pcb', 'breaker', 'waterproofing', 'marble', 'masonry'];
const MED_COST_KEYWORDS = ['repair', 'replace', 'leak', 'wiring', 'polish', 'service', 'clean', 'tile'];

type SurveyRow = {
  category: string;
  description: string;
  distanceKm: number;
  hour: number;
  ratePkr: number;
};

type TreeNode =
  | { leaf: true; value: number }
  | { leaf: false; featureIdx: number; threshold: number; left: TreeNode; right: TreeNode };

export type ModelMeta = {
  lastTrained: string;
  samples: number;
  trees: number;
  maePkr: number;
  rmsePkr: number;
};

function encodeFeatures(category: string, description: string, distanceKm: number, hour: number): number[] {
  const catVec = CATEGORIES.map((c) => (c.toLowerCase() === category.toLowerCase() ? 1 : 0));
  const descLow = (description || '').toLowerCase();
  const isHigh = HIGH_COST_KEYWORDS.some((kw) => descLow.includes(kw)) ? 1 : 0;
  const isMed = MED_COST_KEYWORDS.some((kw) => descLow.includes(kw)) ? 1 : 0;
  const isNight = hour >= 20 || hour < 7 ? 1 : 0;
  return [...catVec, isHigh, isMed, distanceKm, isNight];
}

function mean(arr: number[]): number {
  return arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length);
}

function variance(arr: number[]): number {
  if (arr.length <= 1) return 0;
  const m = mean(arr);
  return arr.reduce((s, v) => s + (v - m) ** 2, 0) / arr.length;
}

class DeterministicRng {
  private state: number;
  constructor(seed = 42) {
    this.state = seed;
  }
  next(): number {
    this.state = (this.state * 1664525 + 1013904223) % 4294967296;
    return this.state / 4294967296;
  }
}

function buildTree(
  X: number[][],
  y: number[],
  depth: number,
  maxDepth: number,
  minSamplesSplit: number,
  rng: DeterministicRng,
): TreeNode {
  if (depth >= maxDepth || y.length < minSamplesSplit || variance(y) < 1e-6) {
    return { leaf: true, value: mean(y) };
  }

  const nFeatures = X[0].length;
  // Random feature subset per split (sqrt(nFeatures) rounded up)
  const mTry = Math.max(3, Math.ceil(Math.sqrt(nFeatures)));
  const featIndices: number[] = [];
  while (featIndices.length < mTry) {
    const idx = Math.floor(rng.next() * nFeatures);
    if (!featIndices.includes(idx)) featIndices.push(idx);
  }

  let bestScore = Infinity;
  let bestFeat = -1;
  let bestThresh = 0;

  for (const f of featIndices) {
    const vals = Array.from(new Set(X.map((row) => row[f]))).sort((a, b) => a - b);
    for (let i = 0; i < vals.length - 1; i++) {
      const thresh = (vals[i] + vals[i + 1]) / 2;
      const leftY: number[] = [];
      const rightY: number[] = [];
      for (let r = 0; r < X.length; r++) {
        if (X[r][f] <= thresh) leftY.push(y[r]);
        else rightY.push(y[r]);
      }
      if (leftY.length === 0 || rightY.length === 0) continue;
      const score = leftY.length * variance(leftY) + rightY.length * variance(rightY);
      if (score < bestScore) {
        bestScore = score;
        bestFeat = f;
        bestThresh = thresh;
      }
    }
  }

  if (bestFeat === -1) {
    return { leaf: true, value: mean(y) };
  }

  const leftX: number[][] = [];
  const leftY: number[] = [];
  const rightX: number[][] = [];
  const rightY: number[] = [];
  for (let r = 0; r < X.length; r++) {
    if (X[r][bestFeat] <= bestThresh) {
      leftX.push(X[r]);
      leftY.push(y[r]);
    } else {
      rightX.push(X[r]);
      rightY.push(y[r]);
    }
  }

  return {
    leaf: false,
    featureIdx: bestFeat,
    threshold: bestThresh,
    left: buildTree(leftX, leftY, depth + 1, maxDepth, minSamplesSplit, rng),
    right: buildTree(rightX, rightY, depth + 1, maxDepth, minSamplesSplit, rng),
  };
}

function predictTree(node: TreeNode, x: number[]): number {
  if (node.leaf) return node.value;
  return x[node.featureIdx] <= node.threshold ? predictTree(node.left, x) : predictTree(node.right, x);
}

let cachedForest: TreeNode[] = [];
let cachedMeta: ModelMeta | null = null;

function parseSurveyCsv(): SurveyRow[] {
  const raw = fs.readFileSync(SURVEY_CSV_PATH, 'utf-8').trim();
  const lines = raw.split(/\r?\n/).slice(1);
  return lines
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const [category, _area, description, distStr, hourStr, rateStr] = line.split(',');
      return {
        category: category.trim(),
        description: description.trim(),
        distanceKm: Number(distStr),
        hour: Number(hourStr),
        ratePkr: Number(rateStr),
      };
    });
}

export function trainPriceModel(db?: DatabaseSync): ModelMeta {
  const rows = parseSurveyCsv();

  // Also include completed bookings with agreed prices (FR-16 continuous improvement)
  if (db) {
    const completed = db
      .prepare(
        `SELECT category, description, agreed_price_pkr
         FROM bookings
         WHERE job_stage = 'completed' AND agreed_price_pkr IS NOT NULL`,
      )
      .all() as Array<{ category: string; description: string; agreed_price_pkr: number }>;
    for (const c of completed) {
      rows.push({
        category: c.category,
        description: c.description || c.category,
        distanceKm: 1.5,
        hour: 14,
        ratePkr: c.agreed_price_pkr,
      });
    }
  }

  const rng = new DeterministicRng(2026);
  const indices = rows.map((_, i) => i);
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }

  const split = Math.floor(indices.length * 0.8);
  const trainIdx = indices.slice(0, split);
  const testIdx = indices.slice(split);

  const XTrain = trainIdx.map((i) => {
    const r = rows[i];
    return encodeFeatures(r.category, r.description, r.distanceKm, r.hour);
  });
  const yTrain = trainIdx.map((i) => rows[i].ratePkr);

  const nTrees = 30;
  const forest: TreeNode[] = [];
  for (let t = 0; t < nTrees; t++) {
    const bootX: number[][] = [];
    const bootY: number[] = [];
    for (let k = 0; k < XTrain.length; k++) {
      const idx = Math.floor(rng.next() * XTrain.length);
      bootX.push(XTrain[idx]);
      bootY.push(yTrain[idx]);
    }
    forest.push(buildTree(bootX, bootY, 0, 7, 3, rng));
  }

  // Evaluate on 20% held-out test split (NFR-11)
  let absErr = 0;
  let sqErr = 0;
  for (const i of testIdx) {
    const r = rows[i];
    const x = encodeFeatures(r.category, r.description, r.distanceKm, r.hour);
    const pred = mean(forest.map((tree) => predictTree(tree, x)));
    const err = pred - r.ratePkr;
    absErr += Math.abs(err);
    sqErr += err * err;
  }

  const mae = Math.round((absErr / Math.max(1, testIdx.length)) * 100) / 100;
  const rmse = Math.round(Math.sqrt(sqErr / Math.max(1, testIdx.length)) * 100) / 100;

  cachedForest = forest;
  cachedMeta = {
    lastTrained: new Date().toISOString(),
    samples: rows.length,
    trees: nTrees,
    maePkr: mae,
    rmsePkr: rmse,
  };
  return cachedMeta;
}

export function getModelMeta(): ModelMeta {
  if (!cachedMeta) {
    return trainPriceModel();
  }
  return cachedMeta;
}

export function estimateFairPrice(input: {
  category: string;
  description?: string;
  distanceKm?: number;
  hour?: number;
}): { estimatedPkr: number; minPkr: number; maxPkr: number } {
  if (cachedForest.length === 0) {
    trainPriceModel();
  }
  const hour = input.hour ?? new Date().getHours();
  const x = encodeFeatures(input.category, input.description || '', input.distanceKm ?? 1.5, hour);
  const raw = mean(cachedForest.map((tree) => predictTree(tree, x)));
  const estimatedPkr = Math.max(500, Math.round(raw / 50) * 50);
  const minPkr = Math.max(400, Math.round((estimatedPkr * 0.9) / 50) * 50);
  const maxPkr = Math.max(minPkr + 100, Math.round((estimatedPkr * 1.1) / 50) * 50);
  return { estimatedPkr, minPkr, maxPkr };
}

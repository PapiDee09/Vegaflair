import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createWorker, type Worker } from 'tesseract.js';
import type { OcrAdapter, OcrResult } from '../types.js';

const require = createRequire(import.meta.url);

function resolveLocalEngLangPath(): string {
  const pkgPath = require.resolve('@tesseract.js-data/eng/package.json');
  const pkgDir = path.dirname(pkgPath);
  const bestIntDir = path.join(pkgDir, '4.0.0_best_int');
  if (fs.existsSync(path.join(bestIntDir, 'eng.traineddata.gz'))) {
    return bestIntDir;
  }
  return path.join(pkgDir, '4.0.0');
}

/**
 * Local-first, 100% offline open-source OCR adapter powered by Tesseract.js WASM + @tesseract.js-data/eng.
 * Suitable for clean mobile photographs and scanned printed measurement cards.
 * Low-confidence results (including messy/cursive handwriting) are explicitly flagged for mandatory human review.
 */
export class TesseractOcrAdapter implements OcrAdapter {
  public readonly mode = 'local_tesseract_wasm' as const;
  private workerPromise: Promise<Worker> | null = null;
  private readonly langPath: string;

  constructor(langPath?: string) {
    this.langPath = langPath ?? resolveLocalEngLangPath();
  }

  private async getWorker(): Promise<Worker> {
    if (!this.workerPromise) {
      this.workerPromise = createWorker('eng', 1, {
        langPath: this.langPath,
        cacheMethod: 'none',
        gzip: true,
        logger: () => {
          // Keep server logs clean during OCR progress
        },
      });
    }
    return this.workerPromise;
  }

  async recognizeImage(bytes: Uint8Array, _mimeType: string): Promise<OcrResult> {
    const worker = await this.getWorker();
    const result = await worker.recognize(Buffer.from(bytes));
    const text = (result.data.text ?? '').trim();
    const confidence =
      typeof result.data.confidence === 'number' && Number.isFinite(result.data.confidence)
        ? Math.round(result.data.confidence * 10) / 10
        : null;

    const warnings: string[] = [];
    if (!text) {
      warnings.push(
        'Tesseract OCR did not detect readable text in this image. Verify photo lighting/orientation or enter measurements manually.'
      );
    } else if (confidence !== null && confidence < 75) {
      warnings.push(
        `Low OCR confidence (${confidence}%). Cursive handwriting, glare, or skew reduces accuracy — verify every measurement manually before approving.`
      );
    }

    return {
      text,
      confidence,
      engine: 'tesseract.js-wasm (eng 4.0.0_best_int)',
      warnings,
    };
  }

  async terminate(): Promise<void> {
    if (!this.workerPromise) return;
    const w = await this.workerPromise;
    this.workerPromise = null;
    await w.terminate();
  }
}

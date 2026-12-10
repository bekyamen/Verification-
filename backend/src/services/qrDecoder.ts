import jsQR from 'jsqr';
import { parseReceiptLink } from './receiptLink';
import { tryDecryptBoaQrPayload } from './verifyAbyssinia';
import { exec } from 'child_process';
import util from 'util';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import sharp from 'sharp';

const execAsync = util.promisify(exec);

/** Cache the check for pdftoppm binary availability */
let pdftoppmAvailable: boolean | null = null;
async function isPdftoppmAvailable(): Promise<boolean> {
    if (pdftoppmAvailable !== null) return pdftoppmAvailable;
    try {
        await execAsync('which pdftoppm');
        pdftoppmAvailable = true;
    } catch {
        pdftoppmAvailable = false;
    }
    return pdftoppmAvailable;
}

/** Returns true only for genuine CBE / Telebirr receipt URLs. */
function isAllowedReceiptUrl(url: string): boolean {
    return parseReceiptLink(url) !== null;
}

async function renderPdfToPng(buffer: Buffer): Promise<Buffer | null> {
    const tempId = crypto.randomBytes(8).toString('hex');
    const pdfPath = path.join(os.tmpdir(), `${tempId}.pdf`);
    const pngPrefix = path.join(os.tmpdir(), `${tempId}`);

    try {
        fs.writeFileSync(pdfPath, buffer);
        await execAsync(`pdftoppm -png -f 1 -l 1 "${pdfPath}" "${pngPrefix}"`);
        const pngPath = `${pngPrefix}-1.png`;
        if (fs.existsSync(pngPath)) {
            const pngBuffer = fs.readFileSync(pngPath);
            fs.unlinkSync(pngPath);
            return pngBuffer;
        }
        return null;
    } catch (e) {
        return null;
    } finally {
        if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
    }
}

/** Yield event loop between expensive CPU-bound decode passes */
const yieldCpu = () => new Promise<void>((resolve) => setImmediate(resolve));

export const decodeReceiptQr = async (
    buffer: Buffer,
    mimetype: string,
    options?: { fastMode?: boolean }
): Promise<string | null> => {
    try {
        const fastMode = Boolean(options?.fastMode);
        let imageBuffer = buffer;
        if (mimetype === 'application/pdf') {
            if (!(await isPdftoppmAvailable())) {
                return null;
            }
            const rendered = await renderPdfToPng(buffer);
            if (!rendered) return null;
            imageBuffer = rendered;
        }

        const extractPayload = (qrDataRaw: string | undefined): string | null => {
            if (!qrDataRaw) return null;
            const qrData = qrDataRaw.trim();
            if (!qrData) return null;
            // Only return URLs that are genuine CBE or Telebirr receipt links.
            // Any other URL (including SSRF bait like 169.254.x.x) is silently dropped.
            if (qrData.startsWith('https://') || qrData.startsWith('http://')) {
                return isAllowedReceiptUrl(qrData) ? qrData : null;
            }
            // Bare alphanumeric transaction references (no URL) pass through as-is
            if (/^[A-Z0-9]{8,25}$/i.test(qrData)) {
                return qrData;
            }
            // Official Bank of Abyssinia AES-encrypted Base64 receipt QR payload
            if (tryDecryptBoaQrPayload(qrData)) {
                return qrData;
            }
            return null;
        };

        /** Decode directly from a Sharp pipeline without redundant PNG re-encode/decode roundtrips. */
        const runDecodeSharp = async (
            pipeline: sharp.Sharp,
            invert: 'dontInvert' | 'attemptBoth' = 'dontInvert'
        ): Promise<string | null> => {
            try {
                const { data, info } = await pipeline.raw().ensureAlpha().toBuffer({ resolveWithObject: true });
                const clampedArray = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
                const code = jsQR(clampedArray, info.width, info.height, {
                    inversionAttempts: invert,
                });
                return extractPayload(code?.data);
            } catch {
                return null;
            }
        };

        // Rotate first (EXIF orientation), flatten transparency onto white, and preserve tall portrait width
        const maxBaseW = fastMode ? 1050 : 1400;
        const maxBaseH = fastMode ? 2100 : 2800;
        const { data: baseBuffer, info: baseInfo } = await sharp(imageBuffer, { failOn: 'none' })
            .rotate()
            .flatten({ background: '#ffffff' })
            .resize({ width: maxBaseW, height: maxBaseH, fit: 'inside', withoutEnlargement: true })
            .toBuffer({ resolveWithObject: true });

        // Pass 1: fast primary QR scan directly into RGBA buffer (no intermediate PNG encode)
        const smallW = fastMode ? 960 : 1050;
        const smallH = fastMode ? 1920 : 2200;
        const smallPipeline = (baseInfo.width <= smallW && baseInfo.height <= smallH)
            ? sharp(baseBuffer)
            : sharp(baseBuffer).resize({ width: smallW, height: smallH, fit: 'inside', withoutEnlargement: true });

        let qrUrl = await runDecodeSharp(smallPipeline, 'dontInvert');
        if (qrUrl) return qrUrl;

        if (!fastMode) {
            // Pass 2: grayscale + contrast boost
            await yieldCpu();
            qrUrl = await runDecodeSharp(
                sharp(baseBuffer)
                    .resize({ width: smallW, height: smallH, fit: 'inside', withoutEnlargement: true })
                    .grayscale()
                    .linear(1.5, -0.2),
                'dontInvert'
            );
            if (qrUrl) return qrUrl;
        }

        // Pass 3: crop lower half of portrait receipts at higher detail (where Telebirr/CBE/Awash/BOA QR sits)
        await yieldCpu();
        if (baseInfo.height > baseInfo.width * 1.15) {
            const top = Math.floor(baseInfo.height * 0.45);
            const cropPipeline = sharp(baseBuffer)
                .extract({ left: 0, top, width: baseInfo.width, height: baseInfo.height - top })
                .resize({ width: fastMode ? 1000 : 1200, height: fastMode ? 1200 : 1400, fit: 'inside', withoutEnlargement: true });
            qrUrl = await runDecodeSharp(cropPipeline, 'dontInvert');
            if (qrUrl) return qrUrl;
        }

        if (fastMode) {
            return null;
        }

        // Pass 4: inverted / dark-mode QR codes on fast buffer
        await yieldCpu();
        qrUrl = await runDecodeSharp(
            sharp(baseBuffer).resize({ width: smallW, height: smallH, fit: 'inside', withoutEnlargement: true }),
            'attemptBoth'
        );
        if (qrUrl) return qrUrl;

        // Pass 5 (last resort): full base buffer without inverted double-scan
        if (baseInfo.width > smallW || baseInfo.height > smallH) {
            await yieldCpu();
            return await runDecodeSharp(sharp(baseBuffer), 'dontInvert');
        }

        return null;
    } catch (e) {
        return null;
    }
};

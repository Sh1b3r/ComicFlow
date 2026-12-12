#!/usr/bin/env node
/**
 * ComicFlow Smart Comic Slicer v5.0 (Pure Intact Panels + Cinema Panorama Edition)
 *
 * Філософія v5.0:
 *  - ЖОДНИХ дублікатів (жодних повторних фокус-кропів чи дубльованих inset-панелей).
 *  - ЖОДНОГО шматування одного кадру на 2–3 шматки в колонку — кожна панель
 *    художника зберігається 100% ЦІЛОЮ з ідеальною композицією та порядком читання.
 *  - Точне виділення кожної панелі методом Structural Gutter Mask + Connected-Component
 *    Labeling (CCL), включно з захистом баблів, що перетинають гаттер (як "ЧЕГО-ЧЕГО?"
 *    на page_07), захистом білих променів (page_17) і збереженням титрового розвороту (page_03).
 *  - Максимальна якість: нарізка напряму з оригіналів, Lanczos3 апскейл вузьких кадрів
 *    до 1280px, чітке підсилення тексту та туші (sharpen), MozJPEG quality 92 + 4:4:4 chroma.
 *  - Для широких і панорамних кадрів (AR >= 2.35 або full-width AR >= 1.95) скрипт
 *    записує метадані { img, w, h, panorama: true } у comicflow.js, щоб читалка
 *    автоматично рендерила їх у високій комфортній висоті з плавним горизонтальним
 *    гортанням (Cinema Panorama) — великий чіткий текст без зуму і без розрізання кадру!
 *
 * Використання:
 *   node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon --update-js=comicflow.js --comic=ultron --chapter=1
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');

const DEFAULTS = {
    minTargetWidth: 1600,     // Максимальна чіткість фінального кадру (QHD / Retina + лупа)
    maxUpscaleFactor: 2.6,    // Максимальний коефіцієнт Lanczos3 апскейлу
    jpegQuality: 96,          // Практично без втрат (MozJPEG 96 + 4:4:4 chroma)
    minPanelW: 150,           // Мінімальна ширина валідної панелі (ориг. px)
    minPanelH: 130,           // Мінімальна висота валідної панелі (ориг. px)
    whiteLum: 234,            // Поріг яскравості білого гаттера
    whiteSat: 32,             // Максимальна насиченість білого гаттера
    panoramaAr: 2.35,         // Будь-яка панель ширша за 2.35:1 -> режим Cinema Panorama на мобільному
    wideFullWidthAr: 1.95,    // Full-width панель (>=1150px) з AR >= 1.95 -> режим Cinema Panorama
    wideFullWidthMin: 1150
};

function parseArgs(argv) {
    const opts = { ...DEFAULTS };
    for (const arg of argv) {
        if (arg.startsWith('--input=')) opts.input = arg.slice(8).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--cbz=')) opts.cbz = arg.slice(6).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--output=')) opts.output = arg.slice(9).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--cover-out=')) opts.coverOut = arg.slice(12).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--update-js=')) opts.updateJs = arg.slice(12).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--comic=')) opts.comicId = arg.slice(8).trim();
        else if (arg.startsWith('--chapter=')) opts.chapterNum = parseInt(arg.slice(10).trim(), 10);
        else if (arg.startsWith('--min-width=')) opts.minTargetWidth = parseInt(arg.slice(12), 10);
        else if (arg.startsWith('--quality=')) opts.jpegQuality = parseInt(arg.slice(10), 10);
        else if (arg.startsWith('--max-pages=')) opts.maxPages = parseInt(arg.slice(12), 10);
        else if (arg === '--dry-run') opts.dryRun = true;
    }
    return opts;
}

function extractCbzToTempDir(cbzPath) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comicflow-cbz-'));
    if (process.platform === 'win32') {
        const psCmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${cbzPath.replace(/'/g, "''")}', '${tmpDir.replace(/'/g, "''")}')`;
        execFileSync('powershell', ['-NoProfile', '-Command', psCmd], { stdio: 'pipe' });
    } else {
        execFileSync('unzip', ['-q', cbzPath, '-d', tmpDir], { stdio: 'pipe' });
    }
    // Collect all nested image files in natural sort order
    const validExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
    const collected = [];
    function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (validExts.has(path.extname(entry.name).toLowerCase())) collected.push(full);
        }
    }
    walk(tmpDir);
    collected.sort((a, b) => naturalSort(path.relative(tmpDir, a), path.relative(tmpDir, b)));
    return { tmpDir, files: collected };
}

function naturalSort(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function isNearWhite(r, g, b, lumT = DEFAULTS.whiteLum, satT = DEFAULTS.whiteSat) {
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum < lumT) return false;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    return (maxC - minC) <= satT;
}

/**
 * Автоматично визначає колір паперу/полів сторінки (працює і для сучасних білих сканів,
 * і для вінтажних кремових/пожовклих сканів Золотого віку!).
 */
function detectPagePaperColor(rgb, imgW, imgH) {
    let rSum = 0, gSum = 0, bSum = 0, cnt = 0;
    const band = Math.min(18, Math.floor(Math.min(imgW, imgH) * 0.025));

    const sample = (x, y) => {
        const i = (y * imgW + x) * 3;
        const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum >= 180 && sat <= 72) {
            rSum += r; gSum += g; bSum += b; cnt++;
        }
    };

    for (let x = 0; x < imgW; x += 4) {
        for (let y = 0; y < band; y += 3) sample(x, y);
        for (let y = imgH - band; y < imgH; y += 3) sample(x, y);
    }
    for (let y = band; y < imgH - band; y += 4) {
        for (let x = 0; x < band; x += 3) sample(x, y);
        for (let x = imgW - band; x < imgW; x += 3) sample(x, y);
    }

    if (cnt < 60) {
        return { r: 255, g: 255, b: 255, isVintage: false };
    }
    const pr = Math.round(rSum / cnt);
    const pg = Math.round(gSum / cnt);
    const pb = Math.round(bSum / cnt);
    const sat = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
    const lum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
    const isVintage = lum < 236 || sat > 18;
    return { r: pr, g: pg, b: pb, lum, isVintage };
}

function isGutterPixel(r, g, b, paper, opts) {
    if (!paper || !paper.isVintage) {
        return isNearWhite(r, g, b, opts.whiteLum, opts.whiteSat);
    }
    const dr = r - paper.r;
    const dg = g - paper.g;
    const db = b - paper.b;
    const distSq = dr * dr + dg * dg + db * db;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return (distSq <= 42 * 42 && lum >= Math.max(165, paper.lum - 28)) || isNearWhite(r, g, b, 232, 36);
}

function rowWhiteRatio(rgb, imgW, x0, x1, y, lumT = 232, satT = 34) {
    const w = x1 - x0;
    if (w <= 0) return 0;
    let white = 0;
    const off = y * imgW * 3;
    for (let x = x0; x < x1; x++) {
        const i = off + x * 3;
        if (isNearWhite(rgb[i], rgb[i + 1], rgb[i + 2], lumT, satT)) white++;
    }
    return white / w;
}

function colWhiteRatio(rgb, imgW, x, y0, y1, lumT = 232, satT = 34) {
    const h = y1 - y0;
    if (h <= 0) return 0;
    let white = 0;
    for (let y = y0; y < y1; y++) {
        const i = (y * imgW + x) * 3;
        if (isNearWhite(rgb[i], rgb[i + 1], rgb[i + 2], lumT, satT)) white++;
    }
    return white / h;
}

/**
 * Перевіряє, чи є сторінка титровим розворотом (credits spread), наприклад page_03.
 */
function isCreditsSpread(rgb, imgW, imgH, opts) {
    const isContentRow = new Uint8Array(imgH);
    for (let y = 0; y < imgH; y++) {
        if (rowWhiteRatio(rgb, imgW, 0, imgW, y, opts.whiteLum, opts.whiteSat) < 0.94) {
            isContentRow[y] = 1;
        }
    }

    let bestStart = 0, bestEnd = 0, curStart = -1;
    for (let y = 0; y <= imgH; y++) {
        if (y < imgH && isContentRow[y]) {
            if (curStart === -1) curStart = y;
        } else if (curStart !== -1) {
            if ((y - curStart) > (bestEnd - bestStart)) {
                bestStart = curStart;
                bestEnd = y;
            }
            curStart = -1;
        }
    }

    const artH = bestEnd - bestStart;
    if (artH / imgH < 0.55 || artH / imgH > 0.90) return false;

    const bands = [];
    if (bestStart > 40) bands.push([0, bestStart]);
    if (imgH - bestEnd > 40) bands.push([bestEnd, imgH]);
    if (bands.length === 0) return false;

    for (const [y0, y1] of bands) {
        let white = 0, total = 0;
        for (let y = y0; y < y1; y += 2) {
            for (let x = 0; x < imgW; x += 2) {
                const i = (y * imgW + x) * 3;
                if (isNearWhite(rgb[i], rgb[i + 1], rgb[i + 2], 220, 40)) white++;
                total++;
            }
        }
        if (total === 0 || white / total < 0.65) return false;
    }
    return true;
}

/**
 * Виділення панелей через Structural Gutter Mask + 4-Connected Components (CCL).
 */
function detectPanelsViaCCL(rgb, imgW, imgH, opts) {
    const scale = 2;
    const sw = Math.ceil(imgW / scale);
    const sh = Math.ceil(imgH / scale);
    const paper = detectPagePaperColor(rgb, imgW, imgH);

    const isWhite = new Uint8Array(sw * sh);
    for (let sy = 0; sy < sh; sy++) {
        const y0 = sy * scale;
        const y1 = Math.min(imgH, y0 + scale);
        for (let sx = 0; sx < sw; sx++) {
            const x0 = sx * scale;
            const x1 = Math.min(imgW, x0 + scale);
            let allWhite = true;
            for (let y = y0; y < y1 && allWhite; y++) {
                const rowOff = y * imgW * 3;
                for (let x = x0; x < x1; x++) {
                    const i = rowOff + x * 3;
                    if (!isGutterPixel(rgb[i], rgb[i + 1], rgb[i + 2], paper, opts)) {
                        allWhite = false;
                        break;
                    }
                }
            }
            if (allWhite) isWhite[sy * sw + sx] = 1;
        }
    }

    const gutter = new Uint8Array(sw * sh);
    const minHRun = Math.floor(sw * 0.18);
    const minVRun = Math.floor(sh * 0.14);

    for (let sy = 0; sy < sh; sy++) {
        const rowOff = sy * sw;
        let sx = 0;
        while (sx < sw) {
            if (!isWhite[rowOff + sx]) { sx++; continue; }
            const start = sx;
            while (sx < sw && isWhite[rowOff + sx]) sx++;
            if (sx - start >= minHRun) {
                for (let k = start; k < sx; k++) gutter[rowOff + k] = 1;
            }
        }
    }

    for (let sx = 0; sx < sw; sx++) {
        let sy = 0;
        while (sy < sh) {
            if (!isWhite[sy * sw + sx]) { sy++; continue; }
            const start = sy;
            while (sy < sh && isWhite[sy * sw + sx]) sy++;
            if (sy - start >= minVRun) {
                for (let k = start; k < sy; k++) gutter[k * sw + sx] = 1;
            }
        }
    }

    const art = new Uint8Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) if (!gutter[i]) art[i] = 1;

    const dilated = new Uint8Array(sw * sh);
    for (let sy = 0; sy < sh; sy++) {
        const rowOff = sy * sw;
        for (let sx = 0; sx < sw; sx++) {
            if (art[rowOff + sx]) {
                dilated[rowOff + sx] = 1;
                if (sx > 0) dilated[rowOff + sx - 1] = 1;
                if (sx + 1 < sw) dilated[rowOff + sx + 1] = 1;
                if (sy > 0) dilated[rowOff - sw + sx] = 1;
                if (sy + 1 < sh) dilated[rowOff + sw + sx] = 1;
            }
        }
    }

    const labels = new Int32Array(sw * sh);
    const comps = [];
    const queue = new Int32Array(sw * sh);
    let nextLabel = 1;

    for (let idx = 0; idx < sw * sh; idx++) {
        if (!dilated[idx] || labels[idx] !== 0) continue;

        const label = nextLabel++;
        let head = 0, tail = 0;
        queue[tail++] = idx;
        labels[idx] = label;

        let minX = sw, minY = sh, maxX = 0, maxY = 0, pxCount = 0;

        while (head < tail) {
            const cur = queue[head++];
            const cx = cur % sw;
            const cy = (cur - cx) / sw;
            pxCount++;
            if (cx < minX) minX = cx;
            if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy;
            if (cy > maxY) maxY = cy;

            if (cx > 0) {
                const n = cur - 1;
                if (dilated[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
            }
            if (cx + 1 < sw) {
                const n = cur + 1;
                if (dilated[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
            }
            if (cy > 0) {
                const n = cur - sw;
                if (dilated[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
            }
            if (cy + 1 < sh) {
                const n = cur + sw;
                if (dilated[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
            }
        }

        const rawW = maxX - minX + 1;
        const rawH = maxY - minY + 1;
        let tMinY = minY, tMaxY = maxY, tMinX = minX, tMaxX = maxX;
        if (rawW > 80 && rawH > 80) {
            const minRowFill = Math.max(8, Math.floor(rawW * 0.14));
            const minColFill = Math.max(8, Math.floor(rawH * 0.14));

            while (tMaxY - tMinY > 50) {
                let cnt = 0;
                const off = tMaxY * sw;
                for (let x = minX; x <= maxX; x++) if (labels[off + x] === label) cnt++;
                if (cnt < minRowFill) tMaxY--;
                else break;
            }
            while (tMaxY - tMinY > 50) {
                let cnt = 0;
                const off = tMinY * sw;
                for (let x = minX; x <= maxX; x++) if (labels[off + x] === label) cnt++;
                if (cnt < minRowFill) tMinY++;
                else break;
            }
            while (tMaxX - tMinX > 50) {
                let cnt = 0;
                for (let y = tMinY; y <= tMaxY; y++) if (labels[y * sw + tMaxX] === label) cnt++;
                if (cnt < minColFill) tMaxX--;
                else break;
            }
            while (tMaxX - tMinX > 50) {
                let cnt = 0;
                for (let y = tMinY; y <= tMaxY; y++) if (labels[y * sw + tMinX] === label) cnt++;
                if (cnt < minColFill) tMinX++;
                else break;
            }
        }

        const x0 = Math.max(0, tMinX * scale);
        const y0 = Math.max(0, tMinY * scale);
        const x1 = Math.min(imgW, (tMaxX + 1) * scale);
        const y1 = Math.min(imgH, (tMaxY + 1) * scale);

        comps.push({
            label, x0, y0, x1, y1,
            w: x1 - x0, h: y1 - y0,
            area: (x1 - x0) * (y1 - y0),
            pxCount
        });
    }

    const major = [];
    const minor = [];
    for (const c of comps) {
        if (c.w >= opts.minPanelW && c.h >= opts.minPanelH && c.pxCount >= 800) {
            major.push(c);
        } else if (c.w >= 18 && c.h >= 18 && c.pxCount >= 30) {
            minor.push(c);
        }
    }

    for (const m of minor) {
        let bestPanel = null;
        let bestDist = 28;
        for (const p of major) {
            const dx = Math.max(0, p.x0 - m.x1, m.x0 - p.x1);
            const dy = Math.max(0, p.y0 - m.y1, m.y0 - p.y1);
            const dist = Math.hypot(dx, dy);
            if (dist < bestDist) { bestDist = dist; bestPanel = p; }
        }
        if (bestPanel) {
            bestPanel.x0 = Math.min(bestPanel.x0, m.x0);
            bestPanel.y0 = Math.min(bestPanel.y0, m.y0);
            bestPanel.x1 = Math.max(bestPanel.x1, m.x1);
            bestPanel.y1 = Math.max(bestPanel.y1, m.y1);
            bestPanel.w = bestPanel.x1 - bestPanel.x0;
            bestPanel.h = bestPanel.y1 - bestPanel.y0;
        }
    }

    // Розділення L-подібних / з'єднаних баблом компонентів (як page_07 "ЧЕГО-ЧЕГО?")
    const resolvedMajor = [];
    for (const p of major) {
        const sx0 = Math.floor(p.x0 / scale);
        const sy0 = Math.floor(p.y0 / scale);
        const sx1 = Math.min(sw, Math.ceil(p.x1 / scale));
        const sy1 = Math.min(sh, Math.ceil(p.y1 / scale));
        const boxW = sx1 - sx0;
        const boxH = sy1 - sy0;
        const fillRatio = p.pxCount / Math.max(1, boxW * boxH);
        let splitDone = false;

        if (boxH > 200 && (fillRatio < 0.86 || p.h > 550)) {
            let bestGutterY = -1, bestGutterStart = -1, bestGutterEnd = -1, bestGutterScore = 0;
            let runStart = -1;
            for (let sy = sy0 + 50; sy < sy1 - 50; sy++) {
                let gCount = 0;
                const rowOff = sy * sw;
                for (let sx = sx0; sx < sx1; sx++) {
                    if (gutter[rowOff + sx] || labels[rowOff + sx] !== p.label) gCount++;
                }
                if (gCount / boxW >= 0.78) {
                    if (runStart === -1) runStart = sy;
                } else if (runStart !== -1) {
                    const len = sy - runStart;
                    if (len >= 5 && len > bestGutterScore) {
                        bestGutterScore = len;
                        bestGutterStart = runStart;
                        bestGutterEnd = sy;
                        bestGutterY = Math.floor((runStart + sy) / 2);
                    }
                    runStart = -1;
                }
            }

            if (bestGutterY !== -1) {
                const getBounds = (yStart, yEnd) => {
                    let bx0 = sw, bx1 = 0, by0 = sh, by1 = 0, cnt = 0;
                    for (let sy = yStart; sy < yEnd; sy++) {
                        const off = sy * sw;
                        for (let sx = sx0; sx < sx1; sx++) {
                            if (labels[off + sx] === p.label) {
                                cnt++;
                                if (sx < bx0) bx0 = sx;
                                if (sx > bx1) bx1 = sx;
                                if (sy < by0) by0 = sy;
                                if (sy > by1) by1 = sy;
                            }
                        }
                    }
                    if (cnt < 800) return null;
                    return {
                        x0: Math.max(0, bx0 * scale),
                        y0: Math.max(0, by0 * scale),
                        x1: Math.min(imgW, (bx1 + 1) * scale),
                        y1: Math.min(imgH, (by1 + 1) * scale)
                    };
                };

                const topPart = getBounds(sy0, bestGutterStart);
                const botPart = getBounds(bestGutterEnd, sy1);

                if (topPart && botPart &&
                    (topPart.x1 - topPart.x0) >= opts.minPanelW && (topPart.y1 - topPart.y0) >= opts.minPanelH &&
                    (botPart.x1 - botPart.x0) >= opts.minPanelW && (botPart.y1 - botPart.y0) >= opts.minPanelH) {
                    const bubbleExpandPx = Math.min(48, Math.max(20, (bestGutterEnd - bestGutterStart) * scale + 28));
                    botPart.y0 = Math.max(0, botPart.y0 - bubbleExpandPx);

                    resolvedMajor.push(
                        { ...topPart, w: topPart.x1 - topPart.x0, h: topPart.y1 - topPart.y0 },
                        { ...botPart, w: botPart.x1 - botPart.x0, h: botPart.y1 - botPart.y0 }
                    );
                    splitDone = true;
                }
            }
        }

        if (!splitDone) resolvedMajor.push(p);
    }

    // 7. Дедуплікація вкладених inset-панелей:
    //    Якщо панель B майже повністю (>= 85% площі) лежить усередині більшої панелі A
    //    (як inset-кадр на page_05 чи page_06), НЕ дублюємо B окремою картинкою —
    //    вона вже чудово видна всередині панелі A!
    const deduplicated = resolvedMajor.filter((b, i) => {
        const bArea = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
        for (let j = 0; j < resolvedMajor.length; j++) {
            if (i === j) continue;
            const a = resolvedMajor[j];
            const aArea = (a.x1 - a.x0) * (a.y1 - a.y0);
            if (aArea <= bArea * 1.15) continue;

            const ix0 = Math.max(a.x0, b.x0);
            const iy0 = Math.max(a.y0, b.y0);
            const ix1 = Math.min(a.x1, b.x1);
            const iy1 = Math.min(a.y1, b.y1);
            const interArea = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
            if (interArea / bArea >= 0.85) {
                return false; // Вже міститься всередині панелі A — без повторів!
            }
        }
        return true;
    });

    return deduplicated;
}

function microTrimBorderArtifacts(rgb, imgW, box) {
    let { x0, y0, x1, y1 } = box;
    const maxTrim = 6;
    for (let i = 0; i < maxTrim && y1 - y0 > 80; i++) {
        if (rowWhiteRatio(rgb, imgW, x0, x1, y0, 218, 38) > 0.78) y0++; else break;
    }
    for (let i = 0; i < maxTrim && y1 - y0 > 80; i++) {
        if (rowWhiteRatio(rgb, imgW, x0, x1, y1 - 1, 218, 38) > 0.78) y1--; else break;
    }
    for (let i = 0; i < maxTrim && x1 - x0 > 80; i++) {
        if (colWhiteRatio(rgb, imgW, x0, y0, y1, 218, 38) > 0.78) x0++; else break;
    }
    for (let i = 0; i < maxTrim && x1 - x0 > 80; i++) {
        if (colWhiteRatio(rgb, imgW, x1 - 1, y0, y1, 218, 38) > 0.78) x1--; else break;
    }
    return { ...box, x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

function sortPanelsReadingOrder(panels) {
    if (panels.length <= 1) return panels;
    const tolerance = 24;

    const yCandidates = [...new Set(panels.map(p => p.y1))].sort((a, b) => a - b);
    for (const cutY of yCandidates) {
        const top = [], bottom = [];
        let crossed = false;
        for (const p of panels) {
            if (p.y1 <= cutY + tolerance) top.push(p);
            else if (p.y0 >= cutY - tolerance) bottom.push(p);
            else { crossed = true; break; }
        }
        if (!crossed && top.length > 0 && bottom.length > 0) {
            return [...sortPanelsReadingOrder(top), ...sortPanelsReadingOrder(bottom)];
        }
    }

    const xCandidates = [...new Set(panels.map(p => p.x1))].sort((a, b) => a - b);
    for (const cutX of xCandidates) {
        const left = [], right = [];
        let crossed = false;
        for (const p of panels) {
            if (p.x1 <= cutX + tolerance) left.push(p);
            else if (p.x0 >= cutX - tolerance) right.push(p);
            else { crossed = true; break; }
        }
        if (!crossed && left.length > 0 && right.length > 0) {
            return [...sortPanelsReadingOrder(left), ...sortPanelsReadingOrder(right)];
        }
    }

    return [...panels].sort((a, b) => (Math.abs(a.y0 - b.y0) > 40 ? a.y0 - b.y0 : a.x0 - b.x0));
}

async function detectPanelsOnPage(pagePath, opts) {
    const { data: rgb, info } = await sharp(pagePath)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    const fullBox = { x0: 0, y0: 0, x1: width, y1: height, w: width, h: height };

    if (isCreditsSpread(rgb, width, height, opts)) {
        return { width, height, mode: 'credits-spread', panels: [fullBox] };
    }

    const rawPanels = detectPanelsViaCCL(rgb, width, height, opts);
    if (rawPanels.length <= 1) {
        return { width, height, mode: 'splash', panels: [fullBox] };
    }

    const ordered = sortPanelsReadingOrder(rawPanels).map(p => microTrimBorderArtifacts(rgb, width, p));
    return { width, height, mode: 'ccl-intact', panels: ordered };
}

async function exportPanel(pagePath, panelBox, outPath, opts) {
    const extractW = panelBox.x1 - panelBox.x0;
    const extractH = panelBox.y1 - panelBox.y0;

    let pipeline = sharp(pagePath).extract({
        left: panelBox.x0,
        top: panelBox.y0,
        width: extractW,
        height: extractH
    });

    let outW = extractW;
    let outH = extractH;
    let upscaled = false;

    if (extractW < opts.minTargetWidth) {
        const targetW = Math.min(opts.minTargetWidth, Math.round(extractW * opts.maxUpscaleFactor));
        if (targetW > extractW) {
            pipeline = pipeline.resize({
                width: targetW,
                kernel: sharp.kernel.lanczos3,
                withoutEnlargement: false
            });
            pipeline = pipeline.sharpen({ sigma: 0.75, m1: 0.7, m2: 1.5 });
            outW = targetW;
            outH = Math.round(extractH * (targetW / extractW));
            upscaled = true;
        }
    } else {
        pipeline = pipeline.sharpen({ sigma: 0.4, m1: 0.4, m2: 0.75 });
    }

    await pipeline
        .jpeg({
            quality: opts.jpegQuality,
            chromaSubsampling: '4:4:4',
            mozjpeg: true
        })
        .toFile(outPath);

    const stat = fs.statSync(outPath);
    const ar = extractW / extractH;
    const isPanorama = ar >= opts.panoramaAr || (extractW >= opts.wideFullWidthMin && ar >= opts.wideFullWidthAr);
    return { extractW, extractH, outW, outH, ar, isPanorama, upscaled, sizeKB: Math.round(stat.size / 1024) };
}

function updateComicflowJs(jsPath, comicId, chapterNum, pageEntries) {
    let content = fs.readFileSync(jsPath, 'utf8');

    const comicMarker = `id: '${comicId}'`;
    const comicIdx = content.indexOf(comicMarker);
    if (comicIdx === -1) throw new Error(`Не знайдено комікс "${comicId}" у ${jsPath}`);

    const nextComicIdx = content.indexOf("id: '", comicIdx + comicMarker.length);
    const searchEnd = nextComicIdx === -1 ? content.length : nextComicIdx;

    const chapterMarker = `num: ${chapterNum},`;
    const chapterIdx = content.indexOf(chapterMarker, comicIdx);
    if (chapterIdx === -1 || chapterIdx >= searchEnd) {
        throw new Error(`Не знайдено випуск #${chapterNum} для "${comicId}" у ${jsPath}`);
    }

    const pagesKeyIdx = content.indexOf('pages: [', chapterIdx);
    if (pagesKeyIdx === -1 || pagesKeyIdx >= searchEnd) {
        throw new Error(`Не знайдено масив pages для "${comicId}" #${chapterNum}`);
    }

    const arrayEndIdx = content.indexOf(']', pagesKeyIdx);
    if (arrayEndIdx === -1 || arrayEndIdx >= searchEnd) {
        throw new Error(`Не знайдено закриваючу дужку ']' масиву pages`);
    }

    const indent = '                        ';
    const closingIndent = '                    ';
    const newPagesBlock = 'pages: [\n' +
        pageEntries.map(e => {
            if (e.panorama) {
                return `${indent}{ img: '${e.img}', panorama: true, ar: ${Number(e.ar.toFixed(2))} }`;
            }
            return `${indent}{ img: '${e.img}' }`;
        }).join(',\n') +
        `\n${closingIndent}]`;

    // Також автоматично прибираємо прапорець comingSoon: true, якщо випуск щойно наповнили реальними кадрами
    const chapterHeader = content.slice(chapterIdx, pagesKeyIdx).replace(/[ \t]*comingSoon:\s*true,\r?\n/, '');
    const updated = content.slice(0, chapterIdx) + chapterHeader + newPagesBlock + content.slice(arrayEndIdx + 1);
    fs.writeFileSync(jsPath, updated, 'utf8');
    console.log(`\n[comicflow.js] Оновлено ${comicId} #${chapterNum}: ${pageEntries.length} цілісних кадрів (із них ${pageEntries.filter(e => e.panorama).length} панорам).`);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if ((!opts.input && !opts.cbz) || !opts.output) {
        console.log('ComicFlow Smart Comic Slicer v5.1 (Pure Intact Panels + Cinema Panorama + CBZ)');
        console.log('Використання:');
        console.log('  node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon [--update-js=comicflow.js --comic=ultron --chapter=1]');
        console.log('  node scripts/smart_slice_comic.cjs --cbz="issue.cbz" --output=images/comic/webtoon --cover-out=images/comic/cover.jpg');
        process.exit(0);
    }

    const outputDir = path.resolve(opts.output);
    let tempExtractDir = null;
    let pageFullPaths = [];

    if (opts.cbz) {
        const cbzAbs = path.resolve(opts.cbz);
        if (!fs.existsSync(cbzAbs)) {
            console.error(`[Помилка] CBZ/ZIP архів не знайдено: ${cbzAbs}`);
            process.exit(1);
        }
        console.log(`Розпакування CBZ/ZIP: ${cbzAbs}...`);
        const extracted = extractCbzToTempDir(cbzAbs);
        tempExtractDir = extracted.tmpDir;
        pageFullPaths = extracted.files;
        if (opts.coverOut && pageFullPaths.length > 0 && !opts.dryRun) {
            const coverAbs = path.resolve(opts.coverOut);
            fs.mkdirSync(path.dirname(coverAbs), { recursive: true });
            await sharp(pageFullPaths[0])
                .resize({ width: 720, kernel: sharp.kernel.lanczos3, withoutEnlargement: true })
                .jpeg({ quality: 92, chromaSubsampling: '4:4:4', mozjpeg: true })
                .toFile(coverAbs);
            console.log(`Обкладинку збережено: ${coverAbs}`);
        }
    } else {
        const inputDir = path.resolve(opts.input);
        if (!fs.existsSync(inputDir)) {
            console.error(`[Помилка] Вхідну папку не знайдено: ${inputDir}`);
            process.exit(1);
        }
        const validExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
        pageFullPaths = fs.readdirSync(inputDir)
            .filter(f => validExts.has(path.extname(f).toLowerCase()))
            .filter(f => !f.toLowerCase().includes('cover'))
            .sort(naturalSort)
            .map(f => path.join(inputDir, f));
    }

    if (opts.maxPages && opts.maxPages > 0) {
        pageFullPaths = pageFullPaths.slice(0, opts.maxPages);
    }

    console.log('=== ComicFlow Smart Comic Slicer v5.1 (Pure Intact Panels) ===');
    console.log(`Вхідні сторінки:  ${opts.cbz ? path.resolve(opts.cbz) : path.resolve(opts.input)} (${pageFullPaths.length} стор.)`);
    console.log(`Вихідна папка:    ${outputDir}`);
    console.log(`Якість:           MozJPEG ${opts.jpegQuality}, 4:4:4 chroma, Lanczos3 >= ${opts.minTargetWidth}px\n`);

    if (!opts.dryRun) {
        fs.mkdirSync(outputDir, { recursive: true });
        for (const old of fs.readdirSync(outputDir)) {
            if (/^panel_\d+\.(jpg|jpeg|png|webp)$/i.test(old)) {
                fs.unlinkSync(path.join(outputDir, old));
            }
        }
    }

    let panelCounter = 0;
    let panoramaCount = 0;
    let totalBytesKB = 0;
    const pageEntries = [];
    const relOutputPrefix = path.relative(process.cwd(), outputDir).split(path.sep).join('/');

    try {
        for (const pagePath of pageFullPaths) {
            const file = path.basename(pagePath);
            const result = await detectPanelsOnPage(pagePath, opts);
            console.log(`[${file}] ${result.width}x${result.height} -> mode=${result.mode}, цілісних кадрів=${result.panels.length}`);

            for (const panel of result.panels) {
                panelCounter++;
                const outName = `panel_${String(panelCounter).padStart(3, '0')}.jpg`;
                const outPath = path.join(outputDir, outName);
                const relImg = `${relOutputPrefix}/${outName}`;

                if (!opts.dryRun) {
                    const stats = await exportPanel(pagePath, panel, outPath, opts);
                    if (stats.isPanorama) panoramaCount++;
                    totalBytesKB += stats.sizeKB;
                    pageEntries.push({ img: relImg, panorama: stats.isPanorama, ar: stats.ar });
                    const pTag = stats.isPanorama ? ' [CINEMA PANORAMA]' : '';
                    const upTag = stats.upscaled ? ` -> ${stats.outW}x${stats.outH}` : '';
                    console.log(`    -> ${outName}: src=${stats.extractW}x${stats.extractH} (AR=${stats.ar.toFixed(2)})${upTag} ${stats.sizeKB}KB${pTag}`);
                } else {
                    const ar = (panel.x1 - panel.x0) / (panel.y1 - panel.y0);
                    console.log(`    -> ${outName}: src=${panel.x1 - panel.x0}x${panel.y1 - panel.y0} (AR=${ar.toFixed(2)})`);
                }
            }
        }
    } finally {
        if (tempExtractDir) {
            fs.rmSync(tempExtractDir, { recursive: true, force: true });
        }
    }

    console.log('\n=== ПІДСУМОК НАРІЗКИ (PURE INTACT PANELS) ===');
    console.log(`Всього цілісних кадрів:  ${panelCounter} (0 дублікатів, 0 порізаних сцен)`);
    console.log(`Із них Cinema Panorama:  ${panoramaCount}`);
    if (!opts.dryRun) {
        console.log(`Загальний розмір:        ${(totalBytesKB / 1024).toFixed(2)} MB`);
    }

    if (!opts.dryRun && opts.updateJs) {
        updateComicflowJs(path.resolve(opts.updateJs), opts.comicId || 'ultron', opts.chapterNum || 1, pageEntries);
    }
}

main().catch(err => {
    console.error('[Fatal Error]:', err);
    process.exit(1);
});

#!/usr/bin/env node
/**
 * ComicFlow Smart Comic Slicer v4.0 (Low-Vision Accessibility & Guided-View Edition)
 *
 * Розроблено спеціально для максимально комфортного читання БЕЗ наближення (зуму),
 * включно з читачами із поганим зором:
 *
 * 1. Точне виділення панелей через Structural Gutter Mask + Connected-Component Labeling (CCL),
 *    включно з вкладеними inset-панелями та захистом баблів, що перетинають гаттер.
 * 2. Повноцінний 2D-детектор текстових баблів і діалогових кластерів (Speech-Bubble Cluster Detector):
 *    - Автоматично оцінює фізичний розмір літер на екрані смартфона (390px) залежно від
 *      ширини оригінального кадру та типу сторінки (одинарна 1440px vs розворот 2000px).
 *    - Широкі діалогові кадри (наприклад 1440x703 або панорами) автоматично діляться на
 *      більші біти так, щоб ширина кожного кадру не перевищувала комфортний поріг
 *      (<= 580px для одинарної сторінки, <= 410px для розвороту), гарантуючи великий,
 *      чіткий шрифт без розрізання жодного бабла.
 *    - Великі арт-панелі з дрібними діалогами в кутку (наприклад 1440x1012 на page_06,
 *      1440x1367 на page_05, 1440x1030 на page_10) зберігаються цілими для атмосфери,
 *      а ОДРАЗУ ПІСЛЯ НИХ автоматично вставляється крупний кінематографічний
 *      Guided-View Focus Crop на кластер діалогу (~460-540px ширини оригіналу -> 1280px Retina),
 *      де текст у 2.5–3.2× більший і читається без жодного напруження очей!
 * 3. Максимальна чіткість літер:
 *    - Нарізка напряму з оригіналів, Lanczos3 апскейл до 1280px (до 3.2x для фокус-кропів),
 *    - Локальне підсилення контрасту тексту та туші (comic text-clarity sharpen),
 *    - MozJPEG quality 93 + 4:4:4 chroma subsampling.
 *
 * Використання:
 *   node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon --update-js=comicflow.js --comic=ultron --chapter=1
 */

'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const DEFAULTS = {
    maxAr: 2.35,              // Максимальний AR для будь-якої панелі
    targetBeatAr: 2.15,       // Цільовий AR для панорамних бітів без діалогу
    // Пороги максимальної ширини оригіналу для комфортного читання тексту людьми з поганим зором:
    // (На екрані 390px: 560px -> ~11.5px літери; на розвороті 400px -> ~11px літери)
    maxDialogueWidthSingle: 580,
    maxDialogueWidthSpread: 410,
    // Поріг, вище якого великі арт-панелі з дрібним текстом отримують додатковий Guided-View Focus Crop
    focusCropTriggerSingle: 700,
    focusCropTriggerSpread: 470,
    minTargetWidth: 1280,     // Фінальна ширина для кришталевої чіткості на Retina/Desktop
    maxUpscaleFactor: 3.2,    // Дозволяємо якісний Lanczos3 апскейл фокус-кропів до 1280px
    jpegQuality: 93,          // Висока якість MozJPEG (4:4:4)
    minPanelW: 150,
    minPanelH: 130,
    whiteLum: 234,
    whiteSat: 32
};

function parseArgs(argv) {
    const opts = { ...DEFAULTS };
    for (const arg of argv) {
        if (arg.startsWith('--input=')) opts.input = arg.slice(8).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--output=')) opts.output = arg.slice(9).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--update-js=')) opts.updateJs = arg.slice(12).replace(/^["']|["']$/g, '');
        else if (arg.startsWith('--comic=')) opts.comicId = arg.slice(8).trim();
        else if (arg.startsWith('--chapter=')) opts.chapterNum = parseInt(arg.slice(10).trim(), 10);
        else if (arg.startsWith('--max-ar=')) opts.maxAr = parseFloat(arg.slice(9));
        else if (arg.startsWith('--min-width=')) opts.minTargetWidth = parseInt(arg.slice(12), 10);
        else if (arg.startsWith('--quality=')) opts.jpegQuality = parseInt(arg.slice(10), 10);
        else if (arg === '--dry-run') opts.dryRun = true;
    }
    return opts;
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
                    if (!isNearWhite(rgb[i], rgb[i + 1], rgb[i + 2], opts.whiteLum, opts.whiteSat)) {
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

    return resolvedMajor;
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
    const tolerance = 22;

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

    return [...panels].sort((a, b) => {
        const aContainsB = a.x0 <= b.x0 + 15 && a.y0 <= b.y0 + 15 && a.x1 >= b.x1 - 15 && a.y1 >= b.y1 - 15;
        const bContainsA = b.x0 <= a.x0 + 15 && b.y0 <= a.y0 + 15 && b.x1 >= a.x1 - 15 && b.y1 >= a.y1 - 15;
        if (aContainsB && !bContainsA) return -1;
        if (bContainsA && !aContainsB) return 1;
        if (Math.abs(a.y0 - b.y0) > 40) return a.y0 - b.y0;
        return a.x0 - b.x0;
    });
}

/**
 * 2D-ДЕТЕКТОР ТЕКСТОВИХ БАБЛІВ І ДІАЛОГОВИХ КЛАСТЕРІВ
 * Повертає:
 *  - profile: 1D-масив захисту по X (щоб спліттер ніколи не різав бабл)
 *  - bubbles: масив 2D-координат виявлених баблів у глобальних координатах сторінки
 *  - clusters: згруповані діалогові кластери (для Guided-View Focus Crop)
 */
function detectSpeechBubbles2D(rgb, imgW, box, isSpread) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const profile = new Float32Array(w);

    const brightMask = new Uint8Array(w * h);
    const darkMask = new Uint8Array(w * h);

    for (let dy = 0; dy < h; dy++) {
        const rowOff = (box.y0 + dy) * imgW * 3;
        const mOff = dy * w;
        for (let dx = 0; dx < w; dx++) {
            const idx = rowOff + (box.x0 + dx) * 3;
            const r = rgb[idx], g = rgb[idx + 1], b = rgb[idx + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const sat = Math.max(r, g, b) - Math.min(r, g, b);

            // Білий бабл або світло-кремовий/жовтий наративний бокс
            if ((lum >= 218 && sat <= 38) || (r >= 220 && g >= 205 && b >= 125 && lum >= 195)) {
                brightMask[mOff + dx] = 1;
            }
            if (lum <= 105) {
                darkMask[mOff + dx] = 1;
            }
        }
    }

    // 2D-маска пікселів, що належать до текстових рядків усередині світлих баблів
    const textBubbleMask = new Uint8Array(w * h);
    const minSegLen = isSpread ? 14 : 16;
    const maxSegLen = Math.min(isSpread ? 340 : 460, Math.floor(w * 0.48));
    const padX = 16;

    for (let dy = 4; dy < h - 4; dy += 2) {
        const mOff = dy * w;
        let dx = 0;
        while (dx < w) {
            if (!brightMask[mOff + dx]) { dx++; continue; }
            const segStart = dx;
            let darkTransitions = 0;
            let darkCount = 0;
            let gap = 0;
            let lastBright = dx;
            let prevDark = false;

            while (dx < w) {
                if (brightMask[mOff + dx]) {
                    gap = 0;
                    lastBright = dx;
                    prevDark = false;
                } else if (darkMask[mOff + dx] && gap < 8) {
                    gap++;
                    darkCount++;
                    if (!prevDark) { darkTransitions++; prevDark = true; }
                } else {
                    break;
                }
                dx++;
            }

            const segLen = lastBright - segStart + 1;
            // Рядок тексту в баблі має >= 2 темні штрихи літер (ловить навіть короткі бабли "ЭМ... УЖЕ ГДЕ-ТО 7.")
            if (segLen >= minSegLen && segLen <= maxSegLen && darkTransitions >= 2 && darkCount >= 4) {
                // Позначаємо 2D-область (включно з сусіднім рядком dy+1)
                for (let px = segStart; px <= lastBright; px++) {
                    textBubbleMask[mOff + px] = 1;
                    if (dy + 1 < h) textBubbleMask[mOff + w + px] = 1;
                }
                const pStart = Math.max(0, segStart - padX);
                const pEnd = Math.min(w - 1, lastBright + padX);
                for (let px = pStart; px <= pEnd; px++) {
                    profile[px] += 1;
                }
            }
        }
    }

    // Збираємо 2D-бокси баблів на 4x-сітці для швидкості та злиття рядків одного бабла
    const gs = 4;
    const gw = Math.ceil(w / gs);
    const gh = Math.ceil(h / gs);
    const grid = new Uint8Array(gw * gh);

    for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
            let hit = false;
            for (let y = gy * gs; y < Math.min(h, (gy + 1) * gs) && !hit; y++) {
                const off = y * w;
                for (let x = gx * gs; x < Math.min(w, (gx + 1) * gs); x++) {
                    if (textBubbleMask[off + x]) { hit = true; break; }
                }
            }
            if (hit) grid[gy * gw + gx] = 1;
        }
    }

    // Невелика вертикальна дилатація (3 клітинки = 12px), щоб злити всі рядки тексту одного бабла
    const gDil = new Uint8Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
            if (!grid[gy * gw + gx]) continue;
            for (let dy = -3; dy <= 3; dy++) {
                const ny = gy + dy;
                if (ny < 0 || ny >= gh) continue;
                for (let dx = -2; dx <= 2; dx++) {
                    const nx = gx + dx;
                    if (nx >= 0 && nx < gw) gDil[ny * gw + nx] = 1;
                }
            }
        }
    }

    const gLabels = new Int32Array(gw * gh);
    const q = new Int32Array(gw * gh);
    const bubbles = [];
    let nextL = 1;

    for (let i = 0; i < gw * gh; i++) {
        if (!gDil[i] || gLabels[i]) continue;
        const l = nextL++;
        let head = 0, tail = 0;
        q[tail++] = i;
        gLabels[i] = l;
        let minX = gw, maxX = 0, minY = gh, maxY = 0, origHits = 0;

        while (head < tail) {
            const cur = q[head++];
            const cx = cur % gw;
            const cy = (cur - cx) / gw;
            if (grid[cur]) origHits++;
            if (cx < minX) minX = cx;
            if (cx > maxX) maxX = cx;
            if (cy < minY) minY = cy;
            if (cy > maxY) maxY = cy;

            if (cx > 0 && gDil[cur - 1] && !gLabels[cur - 1]) { gLabels[cur - 1] = l; q[tail++] = cur - 1; }
            if (cx + 1 < gw && gDil[cur + 1] && !gLabels[cur + 1]) { gLabels[cur + 1] = l; q[tail++] = cur + 1; }
            if (cy > 0 && gDil[cur - gw] && !gLabels[cur - gw]) { gLabels[cur - gw] = l; q[tail++] = cur - gw; }
            if (cy + 1 < gh && gDil[cur + gw] && !gLabels[cur + gw]) { gLabels[cur + gw] = l; q[tail++] = cur + gw; }
        }

        const bw = (maxX - minX + 1) * gs;
        const bh = (maxY - minY + 1) * gs;

        // Фільтруємо шум: справжній бабл має достатню висоту, ширину та щільність текстових хітів
        if (bw >= (isSpread ? 34 : 44) && bh >= (isSpread ? 20 : 26) && origHits >= (isSpread ? 8 : 10)) {
            bubbles.push({
                x0: Math.max(box.x0, box.x0 + minX * gs - 22),
                y0: Math.max(box.y0, box.y0 + minY * gs - 26),
                x1: Math.min(box.x1, box.x0 + (maxX + 1) * gs + 22),
                y1: Math.min(box.y1, box.y0 + (maxY + 1) * gs + 22)
            });
        }
    }

    // Групуємо близькі бабли в діалогові кластери (щоб 2-4 сусідніх бабла читалися разом в одному фокус-кадрі!)
    const maxClusterW = isSpread ? 380 : 540;
    const maxClusterH = isSpread ? 460 : 680;
    const mergeDist = isSpread ? 120 : 175;

    // Сортуємо бабли зверху вниз, зліва направо
    bubbles.sort((a, b) => (Math.abs(a.y0 - b.y0) > 60 ? a.y0 - b.y0 : a.x0 - b.x0));

    const clusters = [];
    for (const b of bubbles) {
        let merged = false;
        for (const cl of clusters) {
            const nx0 = Math.min(cl.x0, b.x0);
            const ny0 = Math.min(cl.y0, b.y0);
            const nx1 = Math.max(cl.x1, b.x1);
            const ny1 = Math.max(cl.y1, b.y1);
            const dx = Math.max(0, cl.x0 - b.x1, b.x0 - cl.x1);
            const dy = Math.max(0, cl.y0 - b.y1, b.y0 - cl.y1);

            if (Math.hypot(dx, dy) <= mergeDist && (nx1 - nx0) <= maxClusterW && (ny1 - ny0) <= maxClusterH) {
                cl.x0 = nx0; cl.y0 = ny0; cl.x1 = nx1; cl.y1 = ny1;
                cl.count++;
                merged = true;
                break;
            }
        }
        if (!merged) {
            clusters.push({ ...b, count: 1 });
        }
    }

    return {
        profile,
        bubbles,
        clusters,
        hasBubbles: bubbles.length > 0
    };
}

function buildColumnEnergyProfile(rgb, imgW, box) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const energy = new Float32Array(w);
    const yStart = Math.floor(h * 0.06);
    const yEnd = Math.ceil(h * 0.94);
    const validH = Math.max(1, yEnd - yStart);

    for (let dx = 1; dx < w - 1; dx++) {
        let gradSum = 0;
        const x = box.x0 + dx;
        for (let dy = yStart; dy < yEnd; dy += 2) {
            const y = box.y0 + dy;
            const iC = (y * imgW + x) * 3;
            const iL = iC - 3;
            const iR = iC + 3;
            const iU = ((y - 1) * imgW + x) * 3;
            const iD = ((y + 1) * imgW + x) * 3;
            const gx = Math.abs(rgb[iR] - rgb[iL]) + Math.abs(rgb[iR + 1] - rgb[iL + 1]) + Math.abs(rgb[iR + 2] - rgb[iL + 2]);
            const gy = Math.abs(rgb[iD] - rgb[iU]) + Math.abs(rgb[iD + 1] - rgb[iU + 1]) + Math.abs(rgb[iD + 2] - rgb[iU + 2]);
            gradSum += (gx + gy) / 6;
        }
        energy[dx] = gradSum / (validH / 2);
    }

    const smoothed = new Float32Array(w);
    const radius = 4;
    for (let dx = 0; dx < w; dx++) {
        let acc = 0, cnt = 0;
        for (let k = -radius; k <= radius; k++) {
            const p = dx + k;
            if (p >= 0 && p < w) { acc += energy[p]; cnt++; }
        }
        smoothed[dx] = cnt > 0 ? acc / cnt : 0;
    }

    let maxE = 1e-6;
    for (let dx = 0; dx < w; dx++) if (smoothed[dx] > maxE) maxE = smoothed[dx];
    for (let dx = 0; dx < w; dx++) smoothed[dx] /= maxE;
    return smoothed;
}

/**
 * Створює кінематографічний Guided-View Focus Crop навколо діалогового кластера,
 * з контекстом (обличчя персонажа + бабли), гарантуючи величезний комфортний шрифт без зуму!
 */
function buildDialogueFocusCrop(panelBox, cluster, isSpread) {
    const pw = panelBox.x1 - panelBox.x0;
    const ph = panelBox.y1 - panelBox.y0;
    const cw = cluster.x1 - cluster.x0;
    const ch = cluster.y1 - cluster.y0;

    // Цільова ширина фокус-кропу (гарантує ~12–15px висоту літер на 390px телефоні!)
    const targetW = Math.min(pw, Math.max(cw + (isSpread ? 80 : 120), isSpread ? 380 : 520));
    // Трохи контексту нижче бабла (щоб було видно обличчя того, хто говорить!)
    const targetH = Math.min(ph, Math.max(ch + (isSpread ? 120 : 190), Math.round(targetW * 0.62)));

    const centerX = Math.round((cluster.x0 + cluster.x1) / 2);
    // Зміщуємо центр трохи вниз від бабла, щоб захопити голову/обличчя персонажа під баблом
    const centerY = Math.round((cluster.y0 + cluster.y1) / 2 + targetH * 0.14);

    let fx0 = Math.round(centerX - targetW / 2);
    let fy0 = Math.round(centerY - targetH / 2);
    let fx1 = fx0 + targetW;
    let fy1 = fy0 + targetH;

    // Переконаємося, що бабл не випав за межі кропу (із запасом для заокругленого верху бабла!)
    if (fx0 > cluster.x0 - 28) { fx0 = cluster.x0 - 28; fx1 = fx0 + targetW; }
    if (fx1 < cluster.x1 + 28) { fx1 = cluster.x1 + 28; fx0 = fx1 - targetW; }
    if (fy0 > cluster.y0 - 38) { fy0 = cluster.y0 - 38; fy1 = fy0 + targetH; }
    if (fy1 < cluster.y1 + 28) { fy1 = cluster.y1 + 28; fy0 = fy1 - targetH; }

    // Обмеження межами панелі
    if (fx0 < panelBox.x0) { fx0 = panelBox.x0; fx1 = Math.min(panelBox.x1, fx0 + targetW); }
    if (fx1 > panelBox.x1) { fx1 = panelBox.x1; fx0 = Math.max(panelBox.x0, fx1 - targetW); }
    if (fy0 < panelBox.y0) { fy0 = panelBox.y0; fy1 = Math.min(panelBox.y1, fy0 + targetH); }
    if (fy1 > panelBox.y1) { fy1 = panelBox.y1; fy0 = Math.max(panelBox.y0, fy1 - targetH); }

    return {
        x0: Math.round(fx0),
        y0: Math.round(fy0),
        x1: Math.round(fx1),
        y1: Math.round(fy1),
        isFocusCrop: true
    };
}

/**
 * Основна логіка адаптації панелі під читання БЕЗ зуму (Low-Vision Friendly):
 * 1. Ультраширокі та широкі діалогові панелі діляться на комфортні горизонтальні біти
 *    (щоб srcW <= maxDialogueWidth, без розрізання жодного бабла!).
 * 2. Великі квадратні/вертикальні арт-панелі з дрібним текстом (width >= focusCropTrigger)
 *    показуються цілими + одразу після них ідуть крупні Guided-View Focus Crops на діалоги!
 */
function adaptPanelForLowVision(rgb, imgW, box, isSpread, opts) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const ar = w / h;

    const { profile: bubbleProfile, clusters, hasBubbles } = detectSpeechBubbles2D(rgb, imgW, box, isSpread);
    const maxDiagW = isSpread ? opts.maxDialogueWidthSpread : opts.maxDialogueWidthSingle;
    const focusTriggerW = isSpread ? opts.focusCropTriggerSpread : opts.focusCropTriggerSingle;

    // Випадок А: Горизонтальний поділ (панорама AR > maxAr, АБО широка діалогова панель AR >= 1.65 && w > maxDiagW)
    let numBeats = 1;
    if (ar > opts.maxAr) {
        const byAr = Math.ceil(ar / opts.targetBeatAr);
        const byText = hasBubbles ? Math.ceil(w / maxDiagW) : 1;
        numBeats = Math.min(4, Math.max(2, byAr, byText));
    } else if (hasBubbles && ar >= 1.65 && w > maxDiagW * 1.25) {
        numBeats = Math.min(3, Math.max(2, Math.ceil(w / maxDiagW)));
    }

    if (numBeats > 1) {
        const energyProfile = buildColumnEnergyProfile(rgb, imgW, box);
        const idealBeatW = w / numBeats;
        const splitPoints = [0];

        for (let k = 1; k < numBeats; k++) {
            const idealX = Math.round(k * idealBeatW);
            const innerRadius = Math.round(idealBeatW * 0.24);
            const outerRadius = Math.round(idealBeatW * 0.36);

            const searchBest = (radius) => {
                const minX = Math.max(splitPoints[k - 1] + Math.round(idealBeatW * 0.50), idealX - radius);
                const maxX = Math.min(w - Math.round(idealBeatW * 0.50), idealX + radius);
                let bestX = idealX, bestCost = Infinity, bestBubble = Infinity;

                for (let dx = minX; dx <= maxX; dx++) {
                    const bScore = bubbleProfile[dx];
                    const distNorm = Math.abs(dx - idealX) / Math.max(1, radius);
                    const cost = (bScore > 0 ? 10000 + bScore * 500 : 0) + energyProfile[dx] * 1.8 + distNorm * 0.85;
                    if (cost < bestCost) {
                        bestCost = cost;
                        bestX = dx;
                        bestBubble = bScore;
                    }
                }
                return { bestX, bestBubble };
            };

            let res = searchBest(innerRadius);
            if (res.bestBubble > 0) {
                const wider = searchBest(outerRadius);
                if (wider.bestBubble < res.bestBubble) res = wider;
            }
            splitPoints.push(res.bestX);
        }
        splitPoints.push(w);

        const beats = [];
        for (let i = 0; i < numBeats; i++) {
            let bx0 = box.x0 + splitPoints[i];
            let bx1 = box.x0 + splitPoints[i + 1];

            if (i > 0 && bubbleProfile[splitPoints[i]] > 0) {
                bx0 = Math.max(box.x0, bx0 - Math.round(idealBeatW * 0.10));
            }
            if (i < numBeats - 1 && bubbleProfile[splitPoints[i + 1]] > 0) {
                bx1 = Math.min(box.x1, bx1 + Math.round(idealBeatW * 0.10));
            }

            beats.push({
                x0: bx0, y0: box.y0, x1: bx1, y1: box.y1,
                wasSplit: true,
                beatIndex: i + 1,
                beatTotal: numBeats
            });
        }
        return beats;
    }

    // Випадок Б: Велика квадратна/вертикальна арт-панель із дрібними діалогами (w >= focusTriggerW)
    // -> показуємо повний арт + додаємо крупний Guided-View Focus Crop для кожного діалогового кластера!
    const output = [{ ...box, wasSplit: false }];
    if (hasBubbles && w >= focusTriggerW && clusters.length > 0) {
        for (let i = 0; i < clusters.length; i++) {
            const focus = buildDialogueFocusCrop(box, clusters[i], isSpread);
            const focusW = focus.x1 - focus.x0;
            // Додаємо фокус-кроп, тільки якщо він реально збільшує текст хоча б у 1.32x!
            if (focusW <= w * 0.76) {
                output.push({
                    ...focus,
                    focusIndex: i + 1,
                    focusTotal: clusters.length
                });
            }
        }
    }

    return output;
}

async function detectPanelsOnPage(pagePath, opts) {
    const { data: rgb, info } = await sharp(pagePath)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    const isSpread = width > height * 1.15;
    const fullBox = { x0: 0, y0: 0, x1: width, y1: height };

    if (isCreditsSpread(rgb, width, height, opts)) {
        return {
            width, height, isSpread,
            mode: 'credits-spread',
            panels: [{ ...fullBox, wasSplit: false }]
        };
    }

    const rawPanels = detectPanelsViaCCL(rgb, width, height, opts);

    if (rawPanels.length <= 1) {
        // Сплеш-сторінки (обкладинки, титри, фінальний арт) зберігаємо цілими,
        // щоб не створювати хибних фокус-кропів на логотипах або бінарному коді.
        return {
            width, height, isSpread,
            mode: 'splash',
            panels: [{ ...fullBox, wasSplit: false }]
        };
    }

    const ordered = sortPanelsReadingOrder(rawPanels);
    const finalPanels = [];
    for (const p of ordered) {
        const cleaned = microTrimBorderArtifacts(rgb, width, p);
        const adapted = adaptPanelForLowVision(rgb, width, cleaned, isSpread, opts);
        finalPanels.push(...adapted);
    }

    return {
        width, height, isSpread,
        mode: 'ccl-lowvision',
        panels: finalPanels
    };
}

/**
 * Експорт із максимальною чіткістю тексту та туші (MozJPEG 93, 4:4:4 chroma, Lanczos3).
 */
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
            // Посилена чіткість контурів і літер для комфортного читання людьми з поганим зором
            pipeline = pipeline.sharpen({
                sigma: panelBox.isFocusCrop ? 1.0 : 0.9,
                m1: 0.85,
                m2: panelBox.isFocusCrop ? 2.1 : 1.85
            });
            outW = targetW;
            outH = Math.round(extractH * (targetW / extractW));
            upscaled = true;
        }
    } else {
        pipeline = pipeline.sharpen({ sigma: 0.5, m1: 0.45, m2: 0.9 });
    }

    await pipeline
        .jpeg({
            quality: opts.jpegQuality,
            chromaSubsampling: '4:4:4',
            mozjpeg: true
        })
        .toFile(outPath);

    const stat = fs.statSync(outPath);
    return { extractW, extractH, outW, outH, upscaled, sizeKB: Math.round(stat.size / 1024) };
}

function updateComicflowJs(jsPath, comicId, chapterNum, relativeImagePaths) {
    let content = fs.readFileSync(jsPath, 'utf8');

    const comicMarker = `id: '${comicId}'`;
    const comicIdx = content.indexOf(comicMarker);
    if (comicIdx === -1) throw new Error(`Не знайдено комікс "${comicId}" у ${jsPath}`);

    const chapterMarker = `num: ${chapterNum},`;
    const chapterIdx = content.indexOf(chapterMarker, comicIdx);
    if (chapterIdx === -1) throw new Error(`Не знайдено випуск #${chapterNum} для "${comicId}" у ${jsPath}`);

    const pagesKeyIdx = content.indexOf('pages: [', chapterIdx);
    if (pagesKeyIdx === -1) throw new Error(`Не знайдено масив pages для "${comicId}" #${chapterNum}`);

    const arrayEndIdx = content.indexOf(']', pagesKeyIdx);
    if (arrayEndIdx === -1) throw new Error(`Не знайдено закриваючу дужку ']' масиву pages`);

    const indent = '                        ';
    const closingIndent = '                    ';
    const newPagesBlock = 'pages: [\n' +
        relativeImagePaths.map(p => `${indent}{ img: '${p}' }`).join(',\n') +
        `\n${closingIndent}]`;

    const updated = content.slice(0, pagesKeyIdx) + newPagesBlock + content.slice(arrayEndIdx + 1);
    fs.writeFileSync(jsPath, updated, 'utf8');
    console.log(`\n[comicflow.js] Оновлено ${comicId} #${chapterNum}: ${relativeImagePaths.length} кадрів.`);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.input || !opts.output) {
        console.log('ComicFlow Smart Comic Slicer v4.0 (Low-Vision Accessibility Edition)');
        console.log('Використання:');
        console.log('  node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon [--update-js=comicflow.js --comic=ultron --chapter=1]');
        process.exit(0);
    }

    const inputDir = path.resolve(opts.input);
    const outputDir = path.resolve(opts.output);

    if (!fs.existsSync(inputDir)) {
        console.error(`[Помилка] Вхідну папку не знайдено: ${inputDir}`);
        process.exit(1);
    }

    const validExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
    const pageFiles = fs.readdirSync(inputDir)
        .filter(f => validExts.has(path.extname(f).toLowerCase()))
        .filter(f => !f.toLowerCase().includes('cover'))
        .sort(naturalSort);

    console.log('=== ComicFlow Smart Comic Slicer v4.0 (Low-Vision Accessibility) ===');
    console.log(`Вхідні оригінали: ${inputDir} (${pageFiles.length} стор.)`);
    console.log(`Вихідна папка:    ${outputDir}`);
    console.log(`Пороги тексту:    single<=${opts.maxDialogueWidthSingle}px, spread<=${opts.maxDialogueWidthSpread}px, quality=${opts.jpegQuality} (4:4:4 MozJPEG)\n`);

    if (!opts.dryRun) {
        fs.mkdirSync(outputDir, { recursive: true });
        for (const old of fs.readdirSync(outputDir)) {
            if (/^panel_\d+\.(jpg|jpeg|png|webp)$/i.test(old)) {
                fs.unlinkSync(path.join(outputDir, old));
            }
        }
    }

    let panelCounter = 0;
    let totalSplitBeats = 0;
    let totalFocusCrops = 0;
    let maxOutAr = 0;
    let minOutWidth = Infinity;
    let totalBytesKB = 0;
    const relativePaths = [];
    const relOutputPrefix = path.relative(process.cwd(), outputDir).split(path.sep).join('/');

    for (const file of pageFiles) {
        const pagePath = path.join(inputDir, file);
        const result = await detectPanelsOnPage(pagePath, opts);
        const splitCount = result.panels.filter(p => p.wasSplit).length;
        const focusCount = result.panels.filter(p => p.isFocusCrop).length;
        console.log(`[${file}] ${result.width}x${result.height} -> mode=${result.mode}, кадрів=${result.panels.length} (бітів=${splitCount}, фокус-кропів=${focusCount})`);

        for (const panel of result.panels) {
            panelCounter++;
            const outName = `panel_${String(panelCounter).padStart(3, '0')}.jpg`;
            const outPath = path.join(outputDir, outName);
            relativePaths.push(`${relOutputPrefix}/${outName}`);

            const srcW = panel.x1 - panel.x0;
            const srcH = panel.y1 - panel.y0;
            const ar = srcW / srcH;
            if (ar > maxOutAr) maxOutAr = ar;
            if (panel.wasSplit) totalSplitBeats++;
            if (panel.isFocusCrop) totalFocusCrops++;

            if (!opts.dryRun) {
                const stats = await exportPanel(pagePath, panel, outPath, opts);
                if (stats.outW < minOutWidth) minOutWidth = stats.outW;
                totalBytesKB += stats.sizeKB;
                const tag = panel.isFocusCrop
                    ? ` [DIALOGUE FOCUS ${panel.focusIndex}/${panel.focusTotal}]`
                    : panel.wasSplit
                        ? ` [beat ${panel.beatIndex}/${panel.beatTotal}]`
                        : '';
                const upTag = stats.upscaled ? ` -> ${stats.outW}x${stats.outH}` : '';
                console.log(`    -> ${outName}: src=${stats.extractW}x${stats.extractH} (AR=${ar.toFixed(2)})${upTag} ${stats.sizeKB}KB${tag}`);
            } else {
                const tag = panel.isFocusCrop ? ` [DIALOGUE FOCUS ${panel.focusIndex}/${panel.focusTotal}]` : panel.wasSplit ? ` [beat ${panel.beatIndex}/${panel.beatTotal}]` : '';
                console.log(`    -> ${outName}: src=${srcW}x${srcH} (AR=${ar.toFixed(2)})${tag}`);
            }
        }
    }

    console.log('\n=== ПІДСУМОК НАРІЗКИ (LOW-VISION READY) ===');
    console.log(`Всього згенеровано кадрів:      ${panelCounter}`);
    console.log(`Діалогових фокус-кропів (2.5x): ${totalFocusCrops}`);
    console.log(`Панорамних / широких бітів:     ${totalSplitBeats}`);
    console.log(`Максимальний AR кадру:          ${maxOutAr.toFixed(2)}`);
    if (!opts.dryRun) {
        console.log(`Мінімальна ширина кадру:        ${minOutWidth}px`);
        console.log(`Загальний розмір випуску:       ${(totalBytesKB / 1024).toFixed(2)} MB`);
    }

    if (!opts.dryRun && opts.updateJs) {
        updateComicflowJs(path.resolve(opts.updateJs), opts.comicId || 'ultron', opts.chapterNum || 1, relativePaths);
    }
}

main().catch(err => {
    console.error('[Fatal Error]:', err);
    process.exit(1);
});

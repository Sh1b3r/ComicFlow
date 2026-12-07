#!/usr/bin/env node
/**
 * ComicFlow Smart Comic Slicer v2.0
 *
 * Нарізає оригінальні сторінки коміксу на послідовні кадри для комфортного
 * вертикального читання (Webtoon / Smart Panel Flow) без втрати якості та
 * без потреби постійно наближати (зумити) вузькі панорамні кадри.
 *
 * Ключові покращення v2.0:
 * 1. Робота напряму з оригінальних сканів (нуль повторної перекомпресії).
 * 2. Якість: 4:4:4 chroma subsampling + mozjpeg (quality 92), Lanczos3
 *    розумний апскейл малих панелей до 1280px + делікатне підвищення різкості
 *    для чіткої туші та тексту в баблах.
 * 3. Читабельність без зуму: ультраширокі кадри (AR > 2.40, наприклад 4:1
 *    або 8.4:1 на розворотах) автоматично діляться на комфортні кінематографічні
 *    біти (AR ~1.6–2.2) з урахуванням масок текстових баблів (speech-bubble
 *    protection) та мінімальної візуальної енергії шва, щоб ніколи не різати
 *    текст або обличчя навпіл.
 * 4. Збереження сплеш-сторінок та розворотів титрів (credits spread) цілими.
 * 5. Чисте 4-стороннє обрізання білих полів та тонких артефактів рамки.
 *
 * Використання:
 *   node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon
 *   node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon --update-js=comicflow.js --comic=ultron --chapter=1
 */

'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

// ===== CONFIGURATION DEFAULTS =====
const DEFAULTS = {
    maxAr: 2.45,            // Максимальне співвідношення сторін (W/H) перед розумним поділом
    targetBeatAr: 2.35,     // Цільове співвідношення сторін для розбитих панорамних бітів (4.4:1 -> 2 біти, 8.4:1 -> 4 біти)
    minTargetWidth: 1280,   // Мінімальна ширина фінального зображення (для чіткості на Retina/Desktop)
    maxUpscaleFactor: 2.25, // Максимальний коефіцієнт апскейлу (щоб не розмивати дрібні фрагменти)
    jpegQuality: 92,        // Якість MozJPEG (з 4:4:4 chroma subsampling)
    minPanelW: 140,         // Мінімальна ширина валідної панелі в оригінальних пікселях
    minPanelH: 110,         // Мінімальна висота валідної панелі в оригінальних пікселях
    gutterWhiteLum: 235,    // Поріг яскравості білого гаттера (0..255)
    gutterMaxSat: 30,       // Максимальна насиченість кольору (max-min RGB) для білого гаттера
    gutterCoverage: 0.96,   // Частка білих пікселів у рядку/стовпці для визначення гаттера
    minGutterPx: 5,         // Мінімальна товщина гаттера в пікселях
    maxDepth: 6             // Максимальна глибина рекурсивного XY-cut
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

// ===== PIXEL HELPERS =====
function getPixelRGB(rgb, width, x, y) {
    const idx = (y * width + x) * 3;
    return [rgb[idx], rgb[idx + 1], rgb[idx + 2]];
}

function isNearWhite(r, g, b, lumThresh = DEFAULTS.gutterWhiteLum, satThresh = DEFAULTS.gutterMaxSat) {
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum < lumThresh) return false;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    return (maxC - minC) <= satThresh;
}

function rowWhiteRatio(rgb, imgW, x0, x1, y, lumThresh, satThresh) {
    const w = x1 - x0;
    if (w <= 0) return 0;
    let white = 0;
    const rowOff = y * imgW * 3;
    for (let x = x0; x < x1; x++) {
        const idx = rowOff + x * 3;
        if (isNearWhite(rgb[idx], rgb[idx + 1], rgb[idx + 2], lumThresh, satThresh)) white++;
    }
    return white / w;
}

function colWhiteRatio(rgb, imgW, x, y0, y1, lumThresh, satThresh) {
    const h = y1 - y0;
    if (h <= 0) return 0;
    let white = 0;
    for (let y = y0; y < y1; y++) {
        const idx = (y * imgW + x) * 3;
        if (isNearWhite(rgb[idx], rgb[idx + 1], rgb[idx + 2], lumThresh, satThresh)) white++;
    }
    return white / h;
}

/**
 * Обрізає зовнішні білі поля (4-way trim) з регіону.
 */
function trimWhiteMargins(rgb, imgW, box, opts) {
    let { x0, y0, x1, y1 } = box;
    const lumT = opts.gutterWhiteLum - 3;
    const satT = opts.gutterMaxSat + 4;
    const ratioT = 0.94;

    while (y0 < y1 - 2 && rowWhiteRatio(rgb, imgW, x0, x1, y0, lumT, satT) >= ratioT) y0++;
    while (y1 > y0 + 2 && rowWhiteRatio(rgb, imgW, x0, x1, y1 - 1, lumT, satT) >= ratioT) y1--;
    while (x0 < x1 - 2 && colWhiteRatio(rgb, imgW, x0, y0, y1, lumT, satT) >= ratioT) x0++;
    while (x1 > x0 + 2 && colWhiteRatio(rgb, imgW, x1 - 1, y0, y1, lumT, satT) >= ratioT) x1--;

    return { x0, y0, x1, y1 };
}

/**
 * Видаляє тонкі залишкові 1-4px білі/світло-сірі смужки на краях кадру.
 */
function microTrimBorderArtifacts(rgb, imgW, box) {
    let { x0, y0, x1, y1 } = box;
    const maxTrim = 5;
    for (let i = 0; i < maxTrim && y1 - y0 > 80; i++) {
        if (rowWhiteRatio(rgb, imgW, x0, x1, y0, 215, 40) > 0.72) y0++;
        else break;
    }
    for (let i = 0; i < maxTrim && y1 - y0 > 80; i++) {
        if (rowWhiteRatio(rgb, imgW, x0, x1, y1 - 1, 215, 40) > 0.72) y1--;
        else break;
    }
    for (let i = 0; i < maxTrim && x1 - x0 > 80; i++) {
        if (colWhiteRatio(rgb, imgW, x0, y0, y1, 215, 40) > 0.72) x0++;
        else break;
    }
    for (let i = 0; i < maxTrim && x1 - x0 > 80; i++) {
        if (colWhiteRatio(rgb, imgW, x1 - 1, y0, y1, 215, 40) > 0.72) x1--;
        else break;
    }
    return { x0, y0, x1, y1 };
}

/**
 * Знаходить суцільні гаттери (горизонтальні або вертикальні).
 */
function findHorizontalGutters(rgb, imgW, box, opts) {
    const { x0, y0, x1, y1 } = box;
    const w = x1 - x0;
    // Ігноруємо крайні 4.5% зліва/справа (для full-bleed елементів, що заходять на поля, як на page_05)
    const edgeInset = w > 700 ? Math.min(60, Math.floor(w * 0.045)) : 0;
    const scanX0 = x0 + edgeInset;
    const scanX1 = x1 - edgeInset;
    const gutters = [];
    let runStart = -1;

    for (let y = y0; y < y1; y++) {
        const r = rowWhiteRatio(rgb, imgW, scanX0, scanX1, y, opts.gutterWhiteLum, opts.gutterMaxSat);
        if (r >= opts.gutterCoverage) {
            if (runStart === -1) runStart = y;
        } else {
            if (runStart !== -1) {
                const len = y - runStart;
                if (len >= opts.minGutterPx && runStart > y0 + 20 && y < y1 - 20) {
                    gutters.push({ start: runStart, end: y });
                }
                runStart = -1;
            }
        }
    }
    return gutters;
}

function findVerticalGutters(rgb, imgW, box, opts) {
    const { x0, y0, x1, y1 } = box;
    const gutters = [];
    let runStart = -1;

    for (let x = x0; x < x1; x++) {
        const r = colWhiteRatio(rgb, imgW, x, y0, y1, opts.gutterWhiteLum, opts.gutterMaxSat);
        if (r >= opts.gutterCoverage) {
            if (runStart === -1) runStart = x;
        } else {
            if (runStart !== -1) {
                const len = x - runStart;
                if (len >= opts.minGutterPx && runStart > x0 + 20 && x < x1 - 20) {
                    gutters.push({ start: runStart, end: x });
                }
                runStart = -1;
            }
        }
    }
    return gutters;
}

/**
 * Перевіряє, чи є сторінка титровим розворотом (credits spread),
 * як-от великий арт по центру + білі смуги з текстом авторів зверху/знизу.
 */
function isCreditsSpread(rgb, imgW, imgH, box, opts) {
    const hGutters = findHorizontalGutters(rgb, imgW, box, opts);
    if (hGutters.length === 0) return false;

    const slices = [];
    let curY = box.y0;
    for (const g of hGutters) {
        slices.push({ x0: box.x0, y0: curY, x1: box.x1, y1: g.start });
        curY = g.end;
    }
    slices.push({ x0: box.x0, y0: curY, x1: box.x1, y1: box.y1 });

    // Знаходимо найбільший арт-блок (>= 55% висоти сторінки)
    let dominant = null;
    for (const s of slices) {
        if (!dominant || (s.y1 - s.y0) > (dominant.y1 - dominant.y0)) {
            dominant = s;
        }
    }
    if (!dominant || (dominant.y1 - dominant.y0) / imgH < 0.55) return false;

    // Перевіряємо, що все, що вище та нижче основного арту — це світлі/білі поля з текстом титрів
    const bands = [];
    if (dominant.y0 - box.y0 > 20) bands.push({ x0: box.x0, y0: box.y0, x1: box.x1, y1: dominant.y0 });
    if (box.y1 - dominant.y1 > 20) bands.push({ x0: box.x0, y0: dominant.y1, x1: box.x1, y1: box.y1 });
    if (bands.length === 0) return false;

    for (const s of bands) {
        let whitePx = 0;
        let totalPx = 0;
        for (let y = s.y0; y < s.y1; y += 2) {
            for (let x = s.x0; x < s.x1; x += 2) {
                const idx = (y * imgW + x) * 3;
                if (isNearWhite(rgb[idx], rgb[idx + 1], rgb[idx + 2], 220, 40)) whitePx++;
                totalPx++;
            }
        }
        if (totalPx === 0 || whitePx / totalPx < 0.65) {
            return false;
        }
    }
    return true;
}

/**
 * Перевіряє, чи містить бокс реальний візуальний контент (не порожній білий/чорний прямокутник).
 */
function hasMeaningfulContent(rgb, imgW, box) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    if (w < 40 || h < 40) return false;

    let whitePx = 0;
    let total = 0;
    let sum = 0;
    let sumSq = 0;
    const stepX = Math.max(1, Math.floor(w / 60));
    const stepY = Math.max(1, Math.floor(h / 60));

    for (let y = box.y0; y < box.y1; y += stepY) {
        for (let x = box.x0; x < box.x1; x += stepX) {
            const idx = (y * imgW + x) * 3;
            const r = rgb[idx], g = rgb[idx + 1], b = rgb[idx + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (isNearWhite(r, g, b, 235, 25)) whitePx++;
            sum += lum;
            sumSq += lum * lum;
            total++;
        }
    }
    if (total === 0) return false;
    if (whitePx / total > 0.96) return false;
    const mean = sum / total;
    const variance = (sumSq / total) - (mean * mean);
    return variance > 60;
}

/**
 * Рекурсивне XY-cut розбиття сторінки на окремі панелі у природному порядку читання.
 */
function recursiveXYCut(rgb, imgW, rawBox, opts, depth = 0) {
    const box = trimWhiteMargins(rgb, imgW, rawBox, opts);
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;

    if (w < opts.minPanelW || h < opts.minPanelH) return [];
    if (depth >= opts.maxDepth) return [box];

    // 1. Спочатку пробуємо горизонтальне розбиття (поверхи / tiers зверху вниз)
    const hGutters = findHorizontalGutters(rgb, imgW, box, opts);
    if (hGutters.length > 0) {
        const subBoxes = [];
        let curY = box.y0;
        for (const g of hGutters) {
            subBoxes.push({ x0: box.x0, y0: curY, x1: box.x1, y1: g.start });
            curY = g.end;
        }
        subBoxes.push({ x0: box.x0, y0: curY, x1: box.x1, y1: box.y1 });

        const validSubs = subBoxes.filter(b => (b.y1 - b.y0) >= opts.minPanelH);
        if (validSubs.length > 1) {
            const results = [];
            for (const sub of validSubs) {
                results.push(...recursiveXYCut(rgb, imgW, sub, opts, depth + 1));
            }
            return results;
        }
    }

    // 2. Потім пробуємо вертикальне розбиття (кадри зліва направо всередині поверху)
    const vGutters = findVerticalGutters(rgb, imgW, box, opts);
    if (vGutters.length > 0) {
        const subBoxes = [];
        let curX = box.x0;
        for (const g of vGutters) {
            subBoxes.push({ x0: curX, y0: box.y0, x1: g.start, y1: box.y1 });
            curX = g.end;
        }
        subBoxes.push({ x0: curX, y0: box.y0, x1: box.x1, y1: box.y1 });

        const validSubs = subBoxes.filter(b => (b.x1 - b.x0) >= opts.minPanelW);
        if (validSubs.length > 1) {
            // Якщо колонок > 2 (наприклад, висока ліва панель + сітка 3x2 праворуч на page_16),
            // групуємо сусідні колонки, які мають спільний горизонтальний розріз, щоб зберегти
            // правильний порядок читання зліва направо по рядках (а не по колонках)!
            const grouped = [];
            let i = 0;
            while (i < validSubs.length) {
                const curHasH = findHorizontalGutters(rgb, imgW, trimWhiteMargins(rgb, imgW, validSubs[i], opts), opts).length > 0;
                if (curHasH) {
                    let j = i + 1;
                    while (j < validSubs.length) {
                        const nextHasH = findHorizontalGutters(rgb, imgW, trimWhiteMargins(rgb, imgW, validSubs[j], opts), opts).length > 0;
                        if (!nextHasH) break;
                        const merged = { x0: validSubs[i].x0, y0: box.y0, x1: validSubs[j].x1, y1: box.y1 };
                        if (findHorizontalGutters(rgb, imgW, merged, opts).length > 0) {
                            j++;
                        } else {
                            break;
                        }
                    }
                    if (j > i + 1) {
                        grouped.push({ x0: validSubs[i].x0, y0: box.y0, x1: validSubs[j - 1].x1, y1: box.y1 });
                        i = j;
                        continue;
                    }
                }
                grouped.push(validSubs[i]);
                i++;
            }

            const results = [];
            for (const sub of grouped) {
                results.push(...recursiveXYCut(rgb, imgW, sub, opts, depth + 1));
            }
            return results;
        }
    }

    return [box];
}

/**
 * Будує маску захисту текстових баблів (speech bubbles & captions) по колонках X,
 * щоб розумний спліттер панорам НІКОЛИ не розрізав діалог навпіл.
 */
function buildBubbleProtectionProfile(rgb, imgW, box) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const profile = new Float32Array(w);

    // Крок 1: позначити білі/кремові пікселі (потенційні бабли або caption-блоки)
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

            // Білий бабл або світло-жовтий/кремовий наративний бокс
            if ((lum >= 228 && sat <= 35) || (r >= 225 && g >= 215 && b >= 140 && lum >= 205)) {
                brightMask[mOff + dx] = 1;
            }
            if (lum <= 95) {
                darkMask[mOff + dx] = 1;
            }
        }
    }

    // Крок 2: для кожного рядка знаходимо горизонтальні сегменти "світлий фон з темним текстом всередині"
    // або компактні світлі овали баблів (шириною 28..420px, які містять літери всередині).
    const padX = 12;
    for (let dy = 6; dy < h - 6; dy += 2) {
        const mOff = dy * w;
        let dx = 0;
        while (dx < w) {
            if (!brightMask[mOff + dx]) {
                dx++;
                continue;
            }
            // Розширюємо сегмент, дозволяючи прогалини до 7px (товщина літер усередині бабла)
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
                    if (!prevDark) {
                        darkTransitions++;
                        prevDark = true;
                    }
                } else {
                    break;
                }
                dx++;
            }

            const segLen = lastBright - segStart + 1;
            // Ознака рядка тексту всередині бабла: довжина 24..480px і є мінімум 2 темні переходи (літери)
            if (segLen >= 24 && segLen <= Math.min(480, w * 0.45) && darkTransitions >= 2 && darkCount >= 4) {
                const pStart = Math.max(0, segStart - padX);
                const pEnd = Math.min(w - 1, lastBright + padX);
                for (let px = pStart; px <= pEnd; px++) {
                    profile[px] += 1;
                }
            }
        }
    }

    return profile;
}

/**
 * Будує профіль візуальної енергії (щільності контурів/деталей) для кожної колонки X.
 * Менша енергія = чистіший, спокійніший фон, ідеальне місце для шва.
 */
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

    // Легке згладжування (вікно 9px), щоб уникнути випадкових одиничних колонок
    const smoothed = new Float32Array(w);
    const radius = 4;
    for (let dx = 0; dx < w; dx++) {
        let acc = 0, cnt = 0;
        for (let k = -radius; k <= radius; k++) {
            const p = dx + k;
            if (p >= 0 && p < w) {
                acc += energy[p];
                cnt++;
            }
        }
        smoothed[dx] = cnt > 0 ? acc / cnt : 0;
    }

    // Нормалізація в [0..1]
    let maxE = 1e-6;
    for (let dx = 0; dx < w; dx++) if (smoothed[dx] > maxE) maxE = smoothed[dx];
    for (let dx = 0; dx < w; dx++) smoothed[dx] /= maxE;

    return smoothed;
}

/**
 * Розумний поділ ультрашироких панорамних кадрів (AR > maxAr) на 2..4
 * послідовні читабельні кадри-біти без розрізання текстових баблів.
 */
function splitUltraWidePanel(rgb, imgW, box, opts) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const ar = w / h;

    if (ar <= opts.maxAr) {
        return [{ ...box, wasSplit: false }];
    }

    const numBeats = Math.min(4, Math.max(2, Math.ceil(ar / opts.targetBeatAr)));
    const bubbleProfile = buildBubbleProtectionProfile(rgb, imgW, box);
    const energyProfile = buildColumnEnergyProfile(rgb, imgW, box);

    const idealBeatW = w / numBeats;
    const splitPoints = [0];

    for (let k = 1; k < numBeats; k++) {
        const idealX = Math.round(k * idealBeatW);
        const innerRadius = Math.round(idealBeatW * 0.22);
        const outerRadius = Math.round(idealBeatW * 0.34);

        const searchBest = (radius) => {
            const minX = Math.max(splitPoints[k - 1] + Math.round(idealBeatW * 0.55), idealX - radius);
            const maxX = Math.min(w - Math.round(idealBeatW * 0.55), idealX + radius);
            let bestX = idealX;
            let bestCost = Infinity;
            let bestBubble = Infinity;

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
            return { bestX, bestBubble, bestCost };
        };

        let res = searchBest(innerRadius);
        // Якщо у внутрішньому вікні шов зачіпає бабл, розширюємо пошук, щоб обійти його
        if (res.bestBubble > 0) {
            const wider = searchBest(outerRadius);
            if (wider.bestBubble < res.bestBubble) {
                res = wider;
            }
        }
        splitPoints.push(res.bestX);
    }
    splitPoints.push(w);

    const beats = [];
    for (let i = 0; i < numBeats; i++) {
        let bx0 = box.x0 + splitPoints[i];
        let bx1 = box.x0 + splitPoints[i + 1];

        // Якщо на самому шві все ж був величезний бабл, додаємо невеликий перехлест (overlap 6%),
        // щоб жодна літера не зникла при переході між кадрами
        if (i > 0 && bubbleProfile[splitPoints[i]] > 0) {
            bx0 = Math.max(box.x0, bx0 - Math.round(idealBeatW * 0.06));
        }
        if (i < numBeats - 1 && bubbleProfile[splitPoints[i + 1]] > 0) {
            bx1 = Math.min(box.x1, bx1 + Math.round(idealBeatW * 0.06));
        }

        beats.push({
            x0: bx0,
            y0: box.y0,
            x1: bx1,
            y1: box.y1,
            wasSplit: true,
            beatIndex: i + 1,
            beatTotal: numBeats
        });
    }

    return beats;
}

/**
 * Обробляє одну оригінальну сторінку та повертає масив фінальних координат кадрів.
 */
async function detectPanelsOnPage(pagePath, opts) {
    const { data: rgb, info } = await sharp(pagePath)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    const fullBox = { x0: 0, y0: 0, x1: width, y1: height };
    const trimmedFull = trimWhiteMargins(rgb, width, fullBox, opts);

    // Перевірка на credits spread (зберігаємо цілим, як є)
    if (isCreditsSpread(rgb, width, height, trimmedFull, opts)) {
        return {
            width,
            height,
            mode: 'credits-spread',
            panels: [{ ...fullBox, wasSplit: false }]
        };
    }

    // Рекурсивний XY-cut по реальних білих гаттерах
    const rawPanels = recursiveXYCut(rgb, width, fullBox, opts, 0);

    // Якщо сторінка не розділилась (сплеш-сторінка або full-bleed розворот) — лишаємо цілою
    if (rawPanels.length <= 1) {
        const trimmed = rawPanels.length === 1 ? rawPanels[0] : fullBox;
        // Якщо обрізання з'їло майже всю площу або це чистий full-bleed сплеш
        const keepBox = (trimmed.x1 - trimmed.x0) > width * 0.85 && (trimmed.y1 - trimmed.y0) > height * 0.85
            ? fullBox
            : trimmed;
        return {
            width,
            height,
            mode: 'splash',
            panels: [{ ...keepBox, wasSplit: false }]
        };
    }

    // Мікро-обрізка тонких білих артефактів на краях + фільтр порожніх блоків + спліт ультрашироких панорам
    const finalPanels = [];
    for (const p of rawPanels) {
        const cleaned = microTrimBorderArtifacts(rgb, width, p);
        if (!hasMeaningfulContent(rgb, width, cleaned)) continue;
        const beats = splitUltraWidePanel(rgb, width, cleaned, opts);
        finalPanels.push(...beats);
    }

    return {
        width,
        height,
        mode: 'panels',
        panels: finalPanels
    };
}

/**
 * Експортує один кадр з оригінальної сторінки у високій якості (4:4:4, MozJPEG, Lanczos3).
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

    // Якщо кадр вужчий за minTargetWidth, виконуємо якісний Lanczos3 апскейл + легкий comic sharpen
    if (extractW < opts.minTargetWidth) {
        const targetW = Math.min(opts.minTargetWidth, Math.round(extractW * opts.maxUpscaleFactor));
        if (targetW > extractW) {
            pipeline = pipeline.resize({
                width: targetW,
                kernel: sharp.kernel.lanczos3,
                withoutEnlargement: false
            });
            // Делікатний unsharp mask для чіткої туші та тексту баблів без ореолів
            pipeline = pipeline.sharpen({
                sigma: 0.85,
                m1: 0.75,
                m2: 1.6
            });
            outW = targetW;
            outH = Math.round(extractH * (targetW / extractW));
            upscaled = true;
        }
    } else {
        // Для кадрів у нативній високій роздільності — надлегке відновлення мікроконтрасту
        pipeline = pipeline.sharpen({
            sigma: 0.45,
            m1: 0.4,
            m2: 0.8
        });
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

/**
 * Оновлює масив pages у comicflow.js для вказаного коміксу та випуску.
 */
function updateComicflowJs(jsPath, comicId, chapterNum, relativeImagePaths) {
    let content = fs.readFileSync(jsPath, 'utf8');

    const comicMarker = `id: '${comicId}'`;
    const comicIdx = content.indexOf(comicMarker);
    if (comicIdx === -1) {
        throw new Error(`Не знайдено комікс "${comicId}" у ${jsPath}`);
    }

    const chapterMarker = `num: ${chapterNum},`;
    const chapterIdx = content.indexOf(chapterMarker, comicIdx);
    if (chapterIdx === -1) {
        throw new Error(`Не знайдено випуск #${chapterNum} для "${comicId}" у ${jsPath}`);
    }

    const pagesKeyIdx = content.indexOf('pages: [', chapterIdx);
    if (pagesKeyIdx === -1) {
        throw new Error(`Не знайдено масив pages для "${comicId}" #${chapterNum}`);
    }

    const arrayEndIdx = content.indexOf(']', pagesKeyIdx);
    if (arrayEndIdx === -1) {
        throw new Error(`Не знайдено закриваючу дужку ']' масиву pages`);
    }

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
        console.log('ComicFlow Smart Comic Slicer v2.0');
        console.log('Використання:');
        console.log('  node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon [--update-js=comicflow.js --comic=ultron --chapter=1]');
        console.log('\nОпції:');
        console.log(`  --max-ar=${DEFAULTS.maxAr}        Максимальне співвідношення сторін перед розумним поділом`);
        console.log(`  --min-width=${DEFAULTS.minTargetWidth}    Мінімальна цільова ширина кадру (Lanczos3 апскейл)`);
        console.log(`  --quality=${DEFAULTS.jpegQuality}        Якість MozJPEG (4:4:4 chroma)`);
        console.log('  --dry-run            Лише проаналізувати без запису файлів');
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

    if (pageFiles.length === 0) {
        console.error(`[Помилка] У папці ${inputDir} не знайдено оригінальних сторінок!`);
        process.exit(1);
    }

    console.log('=== ComicFlow Smart Comic Slicer v2.0 ===');
    console.log(`Вхідні оригінали: ${inputDir} (${pageFiles.length} стор.)`);
    console.log(`Вихідна папка:    ${outputDir}`);
    console.log(`Параметри:        maxAR=${opts.maxAr}, minWidth=${opts.minTargetWidth}px, quality=${opts.jpegQuality} (4:4:4 MozJPEG)\n`);

    if (!opts.dryRun) {
        fs.mkdirSync(outputDir, { recursive: true });
        // Очищаємо старі нарізані панелі, щоб не лишилось зайвих хвостів
        for (const old of fs.readdirSync(outputDir)) {
            if (/^panel_\d+\.(jpg|jpeg|png|webp)$/i.test(old)) {
                fs.unlinkSync(path.join(outputDir, old));
            }
        }
    }

    let panelCounter = 0;
    let totalSplitBeats = 0;
    let totalUpscaled = 0;
    let maxOutAr = 0;
    let minOutWidth = Infinity;
    let totalBytesKB = 0;
    const relativePaths = [];

    const relOutputPrefix = path.relative(process.cwd(), outputDir).split(path.sep).join('/');

    for (const file of pageFiles) {
        const pagePath = path.join(inputDir, file);
        const result = await detectPanelsOnPage(pagePath, opts);
        const splitCount = result.panels.filter(p => p.wasSplit).length;
        console.log(`[${file}] ${result.width}x${result.height} -> mode=${result.mode}, кадрів=${result.panels.length}${splitCount > 0 ? ` (в т.ч. ${splitCount} панорамних бітів)` : ''}`);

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

            if (!opts.dryRun) {
                const stats = await exportPanel(pagePath, panel, outPath, opts);
                if (stats.upscaled) totalUpscaled++;
                if (stats.outW < minOutWidth) minOutWidth = stats.outW;
                totalBytesKB += stats.sizeKB;
                const tag = panel.wasSplit ? ` [beat ${panel.beatIndex}/${panel.beatTotal}]` : '';
                const upTag = stats.upscaled ? ` -> ${stats.outW}x${stats.outH} (Lanczos3)` : '';
                console.log(`    -> ${outName}: src=${stats.extractW}x${stats.extractH} (AR=${ar.toFixed(2)})${upTag} ${stats.sizeKB}KB${tag}`);
            } else {
                console.log(`    -> ${outName}: src=${srcW}x${srcH} (AR=${ar.toFixed(2)})${panel.wasSplit ? ` [beat ${panel.beatIndex}/${panel.beatTotal}]` : ''}`);
            }
        }
    }

    console.log('\n=== ПІДСУМОК НАРІЗКИ ===');
    console.log(`Всього згенеровано кадрів: ${panelCounter}`);
    console.log(`Панорамних бітів (без зуму): ${totalSplitBeats}`);
    console.log(`Максимальний AR кадру:       ${maxOutAr.toFixed(2)} (раніше було до 8.40!)`);
    if (!opts.dryRun) {
        console.log(`Мінімальна ширина кадру:     ${minOutWidth}px (раніше було 440px!)`);
        console.log(`Апскейлено Lanczos3:         ${totalUpscaled} кадрів`);
        console.log(`Загальний розмір випуску:    ${(totalBytesKB / 1024).toFixed(2)} MB`);
    }

    if (!opts.dryRun && opts.updateJs) {
        const jsPath = path.resolve(opts.updateJs);
        updateComicflowJs(jsPath, opts.comicId || 'ultron', opts.chapterNum || 1, relativePaths);
    }
}

main().catch(err => {
    console.error('[Fatal Error]:', err);
    process.exit(1);
});

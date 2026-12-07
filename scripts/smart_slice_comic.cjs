#!/usr/bin/env node
/**
 * ComicFlow Smart Comic Slicer v3.0 (Connected-Component + Bubble-Aware Engine)
 *
 * Використовує 4-зв'язні компоненти (Connected-Component Labeling) на масці арту
 * для точного виділення КОЖНОЇ панелі коміксу — навіть за наявності:
 *  - full-bleed виступів (як на page_07),
 *  - вкладених inset-панелей з білою рамкою (як на page_06),
 *  - текстових баблів, що нависають поверх гаттера (як "ЧЕГО-ЧЕГО?" на page_07),
 *  - складних розворотів 2000x1537 зі змішаними сітками (як на page_16).
 *
 * Гарантії якості та читабельності:
 *  - Нарізка напряму з оригінальних сканів (нуль повторного стиснення).
 *  - MozJPEG quality 92 + 4:4:4 chroma subsampling + Lanczos3 апскейл до 1280px
 *    + делікатний comic sharpen для чіткої туші та літер.
 *  - Автоматичний розумний поділ ультрашироких панорам (AR > 2.40) та широких
 *    діалогових full-width кадрів (width >= 1150 && AR >= 1.90 з баблами) на
 *    комфортні біти без розрізання текстових баблів.
 *
 * Використання:
 *   node scripts/smart_slice_comic.cjs --input=images/ultron --output=images/ultron/webtoon --update-js=comicflow.js --comic=ultron --chapter=1
 */

'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const DEFAULTS = {
    maxAr: 2.40,            // Максимальний AR перед обов'язковим розумним поділом
    wideDialogueAr: 1.92,   // AR широких full-width кадрів (>=1150px) з баблами для поділу на 2 біти
    wideDialogueMinW: 1150, // Мінімальна ширина оригіналу для поділу широкого діалогового кадру
    targetBeatAr: 2.25,     // Цільовий AR для панорамних бітів
    minTargetWidth: 1280,   // Цільова ширина фінального кадру (Retina / Desktop)
    maxUpscaleFactor: 2.25, // Максимальний коефіцієнт Lanczos3 апскейлу
    jpegQuality: 92,        // Якість MozJPEG (4:4:4 chroma)
    minPanelW: 150,         // Мінімальна ширина валідної панелі (ориг. px)
    minPanelH: 130,         // Мінімальна висота валідної панелі (ориг. px)
    whiteLum: 234,          // Поріг яскравості білого гаттера
    whiteSat: 32            // Максимальна насиченість білого гаттера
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
    // Шукаємо найбільший суцільний темний/кольоровий блок по вертикалі (основний арт)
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
 * Виділяє панелі методом Connected-Component Labeling (CCL) на зменшеній 2x масці.
 * Кожна панель, оточена білим гаттером, утворює окремий зв'язний компонент —
 * включаючи панелі з баблами, що виступають у гаттер, та вкладені inset-панелі!
 */
function detectPanelsViaCCL(rgb, imgW, imgH, opts) {
    // Працюємо на сітці 2x (швидко, точно до 2px, стійко до дрібного шуму JPEG)
    const scale = 2;
    const sw = Math.ceil(imgW / scale);
    const sh = Math.ceil(imgH / scale);

    // 1. Будуємо структурну маску білого гаттера (gutter = 1, art = 0):
    //    Білі пікселі вважаються гаттером ТІЛЬКИ якщо вони утворюють довгу
    //    горизонтальну (>= 18% ширини) або вертикальну (>= 14% висоти) білу смугу,
    //    або торкаються зовнішнього краю сторінки.
    //    Це захищає білі вибухи/лазерні промені (як на page_17) від розриву панелі на шматки!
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

    // Довгі горизонтальні білі смуги -> гаттер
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

    // Довгі вертикальні білі смуги -> гаттер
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

    // Маска арту: все, що НЕ є структурним гаттером
    const art = new Uint8Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) {
        if (!gutter[i]) art[i] = 1;
    }

    // 2. Легка ерозія гаттера (dilation арту на 1px = 2px в оригіналі),
    //    щоб не рвати тонкі контури баблів, не зачіпаючи гаттери >= 10px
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

    // 3. 4-зв'язні компоненти (BFS) на dilated-масці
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

        // Обрізаємо тонкі bleed-виступи ("хвости"), де компонент займає < 14% ширини/висоти бокса
        // (наприклад, 40px куточок top-left панелі на page_07, що виступає вниз на 110px)
        const rawW = maxX - minX + 1;
        const rawH = maxY - minY + 1;

        let tMinY = minY, tMaxY = maxY, tMinX = minX, tMaxX = maxX;
        if (rawW > 80 && rawH > 80) {
            const minRowFill = Math.max(8, Math.floor(rawW * 0.14));
            const minColFill = Math.max(8, Math.floor(rawH * 0.14));

            // Рахуємо заповнення рядків тільки для нашого label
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
            label,
            x0, y0, x1, y1,
            w: x1 - x0,
            h: y1 - y0,
            area: (x1 - x0) * (y1 - y0),
            pxCount
        });
    }

    // 4. Розділяємо на основні панелі та дрібні фрагменти (наприклад, відірвані бабли/SFX)
    const major = [];
    const minor = [];
    for (const c of comps) {
        if (c.w >= opts.minPanelW && c.h >= opts.minPanelH && c.pxCount >= 800) {
            major.push(c);
        } else if (c.w >= 18 && c.h >= 18 && c.pxCount >= 30) {
            minor.push(c);
        }
    }

    // 5. Перевіряємо: якщо один великий компонент насправді містить усередині себе
    //    інші major-панелі (inset-панель з білою рамкою, як на page_06) — все гаразд,
    //    вони вже розділені як два окремих компоненти!
    //    Але дрібні фрагменти (відірваний текст/бабл) приєднуємо до найближчої major-панелі,
    //    якщо вони поруч (відстань <= 24px).
    for (const m of minor) {
        let bestPanel = null;
        let bestDist = 28;
        for (const p of major) {
            const dx = Math.max(0, p.x0 - m.x1, m.x0 - p.x1);
            const dy = Math.max(0, p.y0 - m.y1, m.y0 - p.y1);
            const dist = Math.hypot(dx, dy);
            if (dist < bestDist) {
                bestDist = dist;
                bestPanel = p;
            }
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

    // 6. Виявлення та розділення L-подібних або з'єднаних баблом компонентів
    //    (наприклад, на page_07, де бабл "ЧЕГО-ЧЕГО?" перекидає місток через горизонтальний гаттер).
    const resolvedMajor = [];
    for (const p of major) {
        const sx0 = Math.floor(p.x0 / scale);
        const sy0 = Math.floor(p.y0 / scale);
        const sx1 = Math.min(sw, Math.ceil(p.x1 / scale));
        const sy1 = Math.min(sh, Math.ceil(p.y1 / scale));
        const boxW = sx1 - sx0;
        const boxH = sy1 - sy0;

        // Перевіряємо, чи має компонент слабку заповненість (< 0.84) або внутрішній
        // майже суцільний горизонтальний гаттер (перерваний лише вузьким баблом <= 20% ширини)
        const fillRatio = p.pxCount / Math.max(1, boxW * boxH);
        let splitDone = false;

        if (boxH > 200 && (fillRatio < 0.86 || p.h > 550)) {
            let bestGutterY = -1;
            let bestGutterStart = -1;
            let bestGutterEnd = -1;
            let bestGutterScore = 0;

            let runStart = -1;
            for (let sy = sy0 + 50; sy < sy1 - 50; sy++) {
                let gCount = 0;
                const rowOff = sy * sw;
                for (let sx = sx0; sx < sx1; sx++) {
                    if (gutter[rowOff + sx] || labels[rowOff + sx] !== p.label) gCount++;
                }
                if (gCount / boxW >= 0.78) {
                    if (runStart === -1) runStart = sy;
                } else {
                    if (runStart !== -1) {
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
            }

            if (bestGutterY !== -1) {
                // Знаходимо власні X-межі верхньої та нижньої половинок (по пікселях p.label)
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
                    // Якщо між topPart і botPart є бабл-місток (наприклад "ЧЕГО-ЧЕГО?"),
                    // розширюємо botPart вгору, щоб захопити весь бабл цілим без обрізання!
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

        if (!splitDone) {
            resolvedMajor.push(p);
        }
    }

    return resolvedMajor;
}

/**
 * Видаляє тонкі залишкові білі лінії (1-5px) по краях кадру.
 */
function microTrimBorderArtifacts(rgb, imgW, box) {
    let { x0, y0, x1, y1 } = box;
    const maxTrim = 6;
    for (let i = 0; i < maxTrim && y1 - y0 > 80; i++) {
        if (rowWhiteRatio(rgb, imgW, x0, x1, y0, 218, 38) > 0.78) y0++;
        else break;
    }
    for (let i = 0; i < maxTrim && y1 - y0 > 80; i++) {
        if (rowWhiteRatio(rgb, imgW, x0, x1, y1 - 1, 218, 38) > 0.78) y1--;
        else break;
    }
    for (let i = 0; i < maxTrim && x1 - x0 > 80; i++) {
        if (colWhiteRatio(rgb, imgW, x0, y0, y1, 218, 38) > 0.78) x0++;
        else break;
    }
    for (let i = 0; i < maxTrim && x1 - x0 > 80; i++) {
        if (colWhiteRatio(rgb, imgW, x1 - 1, y0, y1, 218, 38) > 0.78) x1--;
        else break;
    }
    return { ...box, x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

/**
 * Природне сортування прямокутників панелей у комікс-порядку читання
 * (рекурсивне розбиття простору: спочатку горизонтальний розріз, потім вертикальний).
 * Ідеально обробляє page_07 (висока ліва + 2 праві) і page_16 (висока ліва + 3x2 сітка).
 */
function sortPanelsReadingOrder(panels) {
    if (panels.length <= 1) return panels;

    // 1. Шукаємо горизонтальний розріз y, який чисто ділить панелі на верхню і нижню групи
    //    (допускаємо невеликий перехлест <= 22px, наприклад хвостик бабла "ЧЕГО-ЧЕГО?")
    const tolerance = 22;
    const yCandidates = [...new Set(panels.map(p => p.y1))].sort((a, b) => a - b);
    for (const cutY of yCandidates) {
        const top = [];
        const bottom = [];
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

    // 2. Шукаємо вертикальний розріз x, який чисто ділить панелі на ліву і праву групи
    const xCandidates = [...new Set(panels.map(p => p.x1))].sort((a, b) => a - b);
    for (const cutX of xCandidates) {
        const left = [];
        const right = [];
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

    // 3. Якщо панелі вкладені одна в одну (наприклад, inset-панель на page_06):
    //    більшу зовнішню панель показуємо першою (загальний план), а потім вкладений крупний план!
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
 * Будує профіль захисту текстових баблів і великих SFX по колонках X.
 */
function buildBubbleProtectionProfile(rgb, imgW, box) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const profile = new Float32Array(w);
    let bubbleRowsDetected = 0;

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

            if ((lum >= 226 && sat <= 36) || (r >= 225 && g >= 210 && b >= 130 && lum >= 200)) {
                brightMask[mOff + dx] = 1;
            }
            if (lum <= 95) {
                darkMask[mOff + dx] = 1;
            }
        }
    }

    const padX = 16;
    for (let dy = 6; dy < h - 6; dy += 2) {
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
            if (segLen >= 24 && segLen <= Math.min(480, w * 0.45) && darkTransitions >= 2 && darkCount >= 4) {
                bubbleRowsDetected++;
                const pStart = Math.max(0, segStart - padX);
                const pEnd = Math.min(w - 1, lastBright + padX);
                for (let px = pStart; px <= pEnd; px++) {
                    profile[px] += 1;
                }
            }
        }
    }

    return { profile, hasBubbles: bubbleRowsDetected >= 6 };
}

/**
 * Профіль візуальної енергії (градієнта) по колонках X.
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
 * Розумний поділ ультрашироких панорам (AR > maxAr) та широких діалогових
 * full-width панелей (w >= 1150 && AR >= 1.92 з баблами) на комфортні біти.
 */
function splitWidePanelIfNeeded(rgb, imgW, box, opts) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const ar = w / h;

    const { profile: bubbleProfile, hasBubbles } = buildBubbleProtectionProfile(rgb, imgW, box);

    let numBeats = 1;
    if (ar > opts.maxAr) {
        numBeats = Math.min(4, Math.max(2, Math.ceil(ar / opts.targetBeatAr)));
    } else if (w >= opts.wideDialogueMinW && ar >= opts.wideDialogueAr && hasBubbles) {
        // Широкий full-width кадр із дрібними діалогами (наприклад 1440x702 з баблами) -> 2 великі читабельні біти!
        numBeats = 2;
    }

    if (numBeats <= 1) {
        return [{ ...box, wasSplit: false }];
    }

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
            bx0 = Math.max(box.x0, bx0 - Math.round(idealBeatW * 0.08));
        }
        if (i < numBeats - 1 && bubbleProfile[splitPoints[i + 1]] > 0) {
            bx1 = Math.min(box.x1, bx1 + Math.round(idealBeatW * 0.08));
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
 * Повна детекція кадрів на одній оригінальній сторінці.
 */
async function detectPanelsOnPage(pagePath, opts) {
    const { data: rgb, info } = await sharp(pagePath)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    const fullBox = { x0: 0, y0: 0, x1: width, y1: height };

    // 1. Зберегти credits spread цілим
    if (isCreditsSpread(rgb, width, height, opts)) {
        return {
            width,
            height,
            mode: 'credits-spread',
            panels: [{ ...fullBox, wasSplit: false }]
        };
    }

    // 2. Виділення панелей через Connected-Component Labeling
    const rawPanels = detectPanelsViaCCL(rgb, width, height, opts);

    // Якщо на сторінці лише 1 компонент (сплеш-сторінка або full-bleed розворот)
    if (rawPanels.length <= 1) {
        return {
            width,
            height,
            mode: 'splash',
            panels: [{ ...fullBox, wasSplit: false }]
        };
    }

    // 3. Сортування у природному порядку читання
    const ordered = sortPanelsReadingOrder(rawPanels);

    // 4. Мікро-обрізка білих артефактів + розумний поділ широких/панорамних кадрів
    const finalPanels = [];
    for (const p of ordered) {
        const cleaned = microTrimBorderArtifacts(rgb, width, p);
        const beats = splitWidePanelIfNeeded(rgb, width, cleaned, opts);
        finalPanels.push(...beats);
    }

    return {
        width,
        height,
        mode: 'ccl-panels',
        panels: finalPanels
    };
}

/**
 * Експорт одного кадру напряму з оригіналу (MozJPEG 92, 4:4:4 chroma, Lanczos3).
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
            pipeline = pipeline.sharpen({ sigma: 0.85, m1: 0.75, m2: 1.6 });
            outW = targetW;
            outH = Math.round(extractH * (targetW / extractW));
            upscaled = true;
        }
    } else {
        pipeline = pipeline.sharpen({ sigma: 0.45, m1: 0.4, m2: 0.8 });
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
        console.log('ComicFlow Smart Comic Slicer v3.0 (Connected-Component Engine)');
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

    console.log('=== ComicFlow Smart Comic Slicer v3.0 (CCL + Bubble-Aware) ===');
    console.log(`Вхідні оригінали: ${inputDir} (${pageFiles.length} стор.)`);
    console.log(`Вихідна папка:    ${outputDir}`);
    console.log(`Параметри:        maxAR=${opts.maxAr}, wideDialogueAR=${opts.wideDialogueAr}, minWidth=${opts.minTargetWidth}px, quality=${opts.jpegQuality} (4:4:4 MozJPEG)\n`);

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
        console.log(`[${file}] ${result.width}x${result.height} -> mode=${result.mode}, кадрів=${result.panels.length}${splitCount > 0 ? ` (в т.ч. ${splitCount} бітів)` : ''}`);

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
                const upTag = stats.upscaled ? ` -> ${stats.outW}x${stats.outH}` : '';
                console.log(`    -> ${outName}: src=${stats.extractW}x${stats.extractH} (AR=${ar.toFixed(2)})${upTag} ${stats.sizeKB}KB${tag}`);
            } else {
                console.log(`    -> ${outName}: src=${srcW}x${srcH} (AR=${ar.toFixed(2)})${panel.wasSplit ? ` [beat ${panel.beatIndex}/${panel.beatTotal}]` : ''}`);
            }
        }
    }

    console.log('\n=== ПІДСУМОК НАРІЗКИ ===');
    console.log(`Всього згенеровано кадрів: ${panelCounter}`);
    console.log(`Розбитих широких бітів:    ${totalSplitBeats}`);
    console.log(`Максимальний AR кадру:     ${maxOutAr.toFixed(2)}`);
    if (!opts.dryRun) {
        console.log(`Мінімальна ширина кадру:   ${minOutWidth}px`);
        console.log(`Апскейлено Lanczos3:       ${totalUpscaled} кадрів`);
        console.log(`Загальний розмір випуску:  ${(totalBytesKB / 1024).toFixed(2)} MB`);
    }

    if (!opts.dryRun && opts.updateJs) {
        updateComicflowJs(path.resolve(opts.updateJs), opts.comicId || 'ultron', opts.chapterNum || 1, relativePaths);
    }
}

main().catch(err => {
    console.error('[Fatal Error]:', err);
    process.exit(1);
});

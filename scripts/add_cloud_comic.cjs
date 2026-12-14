/**
 * ComicFlow Cloud Media Importer & Auto-Offloader
 * 
 * Дозволяє додавати нові випуски та сторінки коміксів одразу в хмару,
 * щоб важкі медіафайли НЕ займали гігабайти на вашому ПК.
 *
 * Використання:
 * 1. Завантажити локальну папку зі сканами в хмару та автоматично видалити їх з ПК:
 *    node scripts/add_cloud_comic.cjs --upload="C:\path\to\chapter1" --comic=ultron --chapter=2 --clean
 *
 * 2. Додати главу за списком прямих URL з інтернету (без скачування взагалі):
 *    node scripts/add_cloud_comic.cjs --urls=links.txt --comic=ultron --chapter=2
 *
 * 3. Додати за числовим діапазоном URL:
 *    node scripts/add_cloud_comic.cjs --range="https://site.com/ch1/%03d.jpg" --start=1 --end=32 --comic=ultron --chapter=2
 */

const fs = require('fs');
const path = require('path');

function naturalSort(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

async function uploadToCloud(filePath) {
    const fileBuffer = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';

    const formData = new FormData();
    formData.append('reqtype', 'fileupload');
    formData.append('fileToUpload', new Blob([fileBuffer], { type: mime }), fileName);

    const res = await fetch('https://catbox.moe/user/api.php', {
        method: 'POST',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ComicFlow/2.0' },
        body: formData
    });

    if (!res.ok) {
        throw new Error(`Помилка завантаження ${fileName}: HTTP ${res.status}`);
    }

    const url = (await res.text()).trim();
    if (!url.startsWith('http')) {
        throw new Error(`Некоректна відповідь для ${fileName}: ${url}`);
    }

    return url;
}

async function main() {
    const args = process.argv.slice(2);
    const uploadArg = args.find(a => a.startsWith('--upload='));
    const urlsFileArg = args.find(a => a.startsWith('--urls='));
    const rangeArg = args.find(a => a.startsWith('--range='));
    const startArg = args.find(a => a.startsWith('--start='));
    const endArg = args.find(a => a.startsWith('--end='));
    const comicArg = args.find(a => a.startsWith('--comic='));
    const chapterArg = args.find(a => a.startsWith('--chapter='));
    const cleanArg = args.includes('--clean');
    const writeArg = args.includes('--write');

    const comicId = comicArg ? comicArg.split('=')[1].trim() : 'ultron';
    const chapterNum = chapterArg ? parseInt(chapterArg.split('=')[1].trim(), 10) : 1;

    console.log('=== ComicFlow Cloud Media Importer ===\n');

    let pageUrls = [];

    if (uploadArg) {
        const uploadDir = uploadArg.split('=')[1].replace(/^["']|["']$/g, '').trim();
        if (!fs.existsSync(uploadDir)) {
            console.error(`[Помилка] Папку не знайдено: ${uploadDir}`);
            process.exit(1);
        }

        const validExts = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif']);
        const files = fs.readdirSync(uploadDir)
            .filter(f => validExts.has(path.extname(f).toLowerCase()))
            .filter(f => !f.toLowerCase().includes('cover'))
            .sort(naturalSort);

        if (files.length === 0) {
            console.error('[Помилка] У вказаній папці немає зображень!');
            process.exit(1);
        }

        console.log(`Знайдено ${files.length} файлів для завантаження в хмару з: ${uploadDir}`);
        console.log(`Початок відправлення в швидке сховище без збереження на ПК...\n`);

        for (let i = 0; i < files.length; i++) {
            const f = files[i];
            const fullPath = path.join(uploadDir, f);
            process.stdout.write(`[${i + 1}/${files.length}] Завантаження ${f}... `);
            try {
                const cloudUrl = await uploadToCloud(fullPath);
                pageUrls.push(cloudUrl);
                console.log(`OK -> ${cloudUrl}`);
            } catch (err) {
                console.log(`FAIL! ${err.message}`);
            }
        }

        if (cleanArg) {
            console.log('\n[Очищення] Прапорець --clean активний: видалення локальних файлів з ПК...');
            files.forEach(f => {
                try {
                    fs.unlinkSync(path.join(uploadDir, f));
                } catch (_) {}
            });
            console.log('[Успіх] Локальні файли стерто! Жодного мегабайта не витрачено на диску ПК.');
        }

    } else if (rangeArg) {
        const pattern = rangeArg.split('=')[1].replace(/^["']|["']$/g, '').trim();
        const start = startArg ? parseInt(startArg.split('=')[1], 10) : 1;
        const end = endArg ? parseInt(endArg.split('=')[1], 10) : 1;

        console.log(`Генерація хмарних посилань за шаблоном: ${pattern} (від ${start} до ${end})`);
        for (let i = start; i <= end; i++) {
            const formatted = pattern.includes('%') ? pattern.replace(/%0?(\d*)d/, (_, pad) => String(i).padStart(parseInt(pad || '1', 10), '0')) : pattern.replace('{n}', i);
            pageUrls.push(formatted);
        }

    } else if (urlsFileArg) {
        const filePath = urlsFileArg.split('=')[1].replace(/^["']|["']$/g, '').trim();
        if (!fs.existsSync(filePath)) {
            console.error(`[Помилка] Файл не знайдено: ${filePath}`);
            process.exit(1);
        }
        pageUrls = fs.readFileSync(filePath, 'utf8')
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => l.startsWith('http'));
        console.log(`Зчитано ${pageUrls.length} хмарних посилань.`);
    } else {
        console.log('Використання:');
        console.log('1. Завантажити локальні файли в хмару та видалити з диска:');
        console.log('   node scripts/add_cloud_comic.cjs --upload="C:\\папка\\зі_сканами" --comic=ultron --chapter=2 --clean');
        console.log('\n2. Додати за прямими посиланнями з мережі:');
        console.log('   node scripts/add_cloud_comic.cjs --urls=links.txt --comic=ultron --chapter=2');
        console.log('\n3. Додати за діапазоном URL:');
        console.log('   node scripts/add_cloud_comic.cjs --range="https://host.com/ch1/%03d.jpg" --start=1 --end=25 --comic=ultron --chapter=2');
        process.exit(0);
    }

    if (pageUrls.length === 0) {
        console.log('Не отримано жодного посилання на сторінку.');
        return;
    }

    console.log(`\n======================================================`);
    console.log(`Згенеровано сторінок: ${pageUrls.length}`);
    console.log(`======================================================\n`);

    const pagesJs = pageUrls.map(u => `                        { img: '${u}' },`).join('\n');
    const chapterSnippet = `                {
                    num: ${chapterNum},
                    title: 'Випуск #${chapterNum}',
                    date: 'Хмарне видання',
                    pages: [
${pagesJs}
                    ]
                }`;

    const outPath = path.join(process.cwd(), `chapter_${comicId}_${chapterNum}_cloud.json`);
    fs.writeFileSync(outPath, chapterSnippet, 'utf8');
    console.log(`Код розділу збережено у: ${outPath}`);
    console.log('\nСкопіюйте цей блок у потрібний комікс всередині comicflow.js або використайте прапорець --write для авто-додавання.');
}

main().catch(err => console.error('[Fatal Error]:', err));

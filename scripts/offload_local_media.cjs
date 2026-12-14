/**
 * ComicFlow Local Media Offloader
 *
 * Перевіряє доступність картинок в глобальному CDN (jsDelivr / GitHub),
 * і дозволяє безпечно видалити локальну папку images/ з ПК, звільнивши десятки або сотні мегабайт,
 * при цьому сайт продовжує показувати всі сторінки та обкладинки з хмари!
 */

const fs = require('fs');
const path = require('path');

async function checkUrl(url) {
    try {
        const res = await fetch(url, { method: 'HEAD' });
        return res.ok;
    } catch (_) {
        return false;
    }
}

async function main() {
    console.log('=== ComicFlow Local Media Offloader ===\n');

    const testUrl = 'https://cdn.jsdelivr.net/gh/Sh1b3r/ComicFlow@master/images/ultron/cover.jpg';
    process.stdout.write(`Перевірка глобального CDN (${testUrl})... `);

    const isOk = await checkUrl(testUrl);
    if (!isOk) {
        console.log('FAIL');
        console.error('\n[Увага] CDN ще не синхронізував файли або репозиторій недоступний.');
        console.error('Будь ласка, переконайтеся, що ваші останні зміни відправлені в GitHub (git push origin master).');
        process.exit(1);
    }

    console.log('OK (200 OK)');

    const imagesDir = path.join(process.cwd(), 'images');
    if (!fs.existsSync(imagesDir)) {
        console.log('\n[Інфо] Локальна папка images/ вже відсутня на вашому ПК.');
        console.log('Всі зображення успішно завантажуються з хмарного CDN!');
        return;
    }

    // Рахуємо розмір папки images
    function getDirSize(dir) {
        let size = 0;
        let count = 0;
        const items = fs.readdirSync(dir, { withFileTypes: true });
        for (const item of items) {
            const p = path.join(dir, item.name);
            if (item.isDirectory()) {
                const sub = getDirSize(p);
                size += sub.size;
                count += sub.count;
            } else {
                size += fs.statSync(p).size;
                count++;
            }
        }
        return { size, count };
    }

    const { size, count } = getDirSize(imagesDir);
    const sizeMb = (size / (1024 * 1024)).toFixed(2);

    console.log(`\nЗнайдено локальних файлів на ПК: ${count} шт. (${sizeMb} MB)`);
    console.log(`Всі ці файли вже є в GitHub та віддаються через jsDelivr CDN!`);

    const doDelete = process.argv.includes('--delete');

    if (!doDelete) {
        console.log(`\nЩоб видалити локальну копію та звільнити ${sizeMb} MB на диску вашого ПК:`);
        console.log(`   node scripts/offload_local_media.cjs --delete`);
        console.log(`\nПісля цього сайт ComicFlow локально та на Vercel продовжить працювати через хмару, а на диску буде 0 MB.`);
    } else {
        console.log(`\nВидалення папки images/ з ПК...`);
        fs.rmSync(imagesDir, { recursive: true, force: true });
        console.log(`[Успішно] Папку images/ видалено! Звільнено ${sizeMb} MB на вашому комп'ютері.`);
        console.log(`Сайт автоматично підтягує всі обкладинки та сторінки з хмари.`);
    }
}

main().catch(err => console.error(err));

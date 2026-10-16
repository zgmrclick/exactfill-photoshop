/* ============================================================================
 *  dev/live-css.js — ЛИШЕ ДЛЯ РОЗРОБКИ. У реліз не потрапляє: build-release.sh
 *  бере файли за білим списком, а main.js підключає модуль у try/catch.
 *
 *  ⚠️ НАВІЩО: UXP-розкладку браузерний стенд не міряє (див. PLATFORM.md), а
 *  UXP Developer Tool на цьому Mac немає. Кожна правка CSS коштувала б
 *  перезапуску Photoshop, а вихід 27.11 висне на Cmd+Q. Модуль раз на секунду
 *  перечитує style.css із папки плагіна й підставляє його в <style> — після
 *  `./deploy.sh` панель оновлюється сама. Розмітку й JS так не оновити.
 * ========================================================================== */

const POLL_MS = 1000;

function apply(css) {
    let node = document.getElementById('dev-live-css');
    if (!node) {
        node = document.createElement('style');
        node.id = 'dev-live-css';
        document.head.appendChild(node);
        const link = document.querySelector('link[rel="stylesheet"]');
        if (link) link.remove();
    }
    node.textContent = css;
}

/**
 * Проба: dev/probe.json — перелік CSS-селекторів. Для кожного в
 * PluginData/dev-probe-out.txt лягають розміри й обчислені стилі. Так розкладку
 * можна прочитати з термінала, без знімків екрана. (eval у UXP заборонений,
 * тому тут дані, а не код.)
 */
const PROPS = ['display', 'backgroundColor', 'color', 'borderTopWidth', 'borderTopColor',
               'borderRadius', 'fontSize', 'paddingTop', 'paddingLeft'];

function measure(selector) {
    return Array.from(document.querySelectorAll(selector)).slice(0, 8).map(node => {
        const r = node.getBoundingClientRect();
        const cs = window.getComputedStyle ? window.getComputedStyle(node) : null;
        const style = {};
        if (cs) for (const p of PROPS) style[p] = cs[p];
        return { tag: node.tagName, id: node.id, cls: node.className,
                 x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), style };
    });
}

async function runProbe(source, dataFolder) {
    let out;
    try {
        const spec = JSON.parse(source);
        out = { uxp: require('uxp').versions, viewport: [window.innerWidth, window.innerHeight] };
        for (const sel of spec.measure || []) out[sel] = measure(sel);
    } catch (e) {
        out = { error: e && e.message };
    }
    const file = await dataFolder.createFile('dev-probe-out.txt', { overwrite: true });
    await file.write(JSON.stringify(out, null, 1));
}

async function start() {
    const fs = require('uxp').storage.localFileSystem;
    const folder = await fs.getPluginFolder();
    const dataFolder = await fs.getDataFolder();
    let lastCss = null, lastProbe = null;
    setInterval(async () => {
        try {
            const css = await (await folder.getEntry('style.css')).read();
            if (lastCss === null) lastCss = css;          // перший прохід: CSS уже стоїть
            else if (css !== lastCss) {
                lastCss = css;
                apply(css);
                console.log('[dev] style.css перечитано');
            }
        } catch (e) {
            console.log('[dev] style.css не прочитався:', e.message);
        }
        try {
            const probe = await (await folder.getEntry('dev/probe.json')).read();
            if (probe !== lastProbe) {
                lastProbe = probe;
                await runProbe(probe, dataFolder);
            }
        } catch (e) { /* проби нема — нормально */ }
    }, POLL_MS);
}

module.exports = { start };

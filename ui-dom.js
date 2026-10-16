/* ============================================================================
 *  ui-dom.js — дрібні цеглинки для ручної збірки DOM.
 *
 *  ⚠️ НАВІЩО: у панелі п'ять функцій рендеру (витрати, референси, пресети,
 *  історія, кеш) повторювали той самий трирядковий шаблон
 *  «createElement → className → textContent → appendChild» близько сорока разів.
 *  Помилка в такому шаблоні не падає — вона просто не малює рядок.
 *
 *  Тут НЕМА шаблонізатора і немає innerHTML з даними: у панелі трапляється
 *  довільний текст користувача (промпти, назви пресетів), і єдиний безпечний
 *  спосіб його показати — textContent.
 *
 *  Модуль підключається через require(), не через <script>, тому його
 *  top-level імена не конфліктують зі спільним scope панелі.
 * ========================================================================== */

/** Елемент із класом і текстом. Порожні className/text просто не ставимо. */
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
    return node;
}

/** Прибирає дітей. Окремо від fill(), бо порожній стан теж треба вміти. */
function clear(node) {
    if (node) node.innerHTML = '';
}

/**
 * Замінює вміст контейнера набором готових дітей.
 * Відсутній контейнер — не помилка: секцію могли прибрати з розмітки, і рендер
 * не має через це валити всю ініціалізацію.
 * Першій дитині ставимо клас row-first: роздільник рядків малює border-top, а
 * :first-child у UXP не перевірений (:empty і :nth-child він ігнорує мовчки).
 */
function fill(node, children) {
    if (!node) return;
    node.innerHTML = '';
    let first = true;
    for (const child of children) {
        if (!child) continue;
        if (first && child.classList) child.classList.add('row-first');
        first = false;
        node.appendChild(child);
    }
    return node;
}

/**
 * Вмикає/вимикає кнопку-div. ⚠️ У div немає рідного disabled: клік дійшов би
 * до обробника. Тому стан живе в трьох місцях одразу — властивість (її
 * читають обробники й тести), aria-disabled (екранний читач) і клас (вигляд).
 */
function setDisabled(node, on) {
    if (!node) return;
    node.disabled = Boolean(on);
    node.setAttribute('aria-disabled', on ? 'true' : 'false');
    node.classList.toggle('is-disabled', Boolean(on));
}

/**
 * Робить div[role=button] кнопкою: клік і Enter/Пробіл з клавіатури, а
 * вимкнена кнопка обробник не викликає.
 *
 * ⚠️ ЧОМУ НЕ <button>: від Photoshop 27.11 UXP малює <button> рідним віджетом
 * і ігнорує наші background/border — головна кнопка ставала сірою, а активний
 * рівень якості переставав відрізнятися від решти. div UXP малює за CSS.
 */
function button(node, onClick) {
    if (!node) return node;
    if (!node.getAttribute('role')) node.setAttribute('role', 'button');
    if (node.getAttribute('tabindex') === null) node.setAttribute('tabindex', '0');
    if (node.disabled === undefined) node.disabled = node.getAttribute('aria-disabled') === 'true';
    node.addEventListener('click', e => { if (!node.disabled) onClick(e); });
    node.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.preventDefault) e.preventDefault();
        if (!node.disabled) onClick(e);
    });
    return node;
}

/**
 * Кнопка-хрестик, якою в панелі видаляють усе: референс, пресет, запис історії,
 * запис кешу. Була скопійована чотири рази, і в одній копії загубився title.
 */
function iconButton({ title, onClick, className = 'icon-btn', glyph = '✕' }) {
    const btn = el('div', className, glyph);
    if (title) btn.title = title;
    // ⚠️ Гліф ✕ для екранного читача — це «знак множення». Без aria-label
    // кнопка озвучувалась саме так, тому підпис тут обов'язковий, а не окраса.
    btn.setAttribute('aria-label', title || glyph);
    return button(btn, onClick);
}

/** Текстова кнопка-div (вставити з кешу тощо). */
function textButton({ text, title, className = 'mini-btn', onClick }) {
    const btn = el('div', className, text);
    if (title) btn.title = title;
    return button(btn, onClick);
}

/**
 * sp-picker у Photoshop не перебудовує закритий trigger після асинхронної
 * заміни options. Тому збираємо весь control поза DOM і підміняємо його вже
 * готовим — разом із value, що збігається з одним із пунктів.
 */
function fillPicker(id, items, selectedValue) {
    const old = document.getElementById(id);
    if (!old) return null;

    const picker = document.createElement('sp-picker');
    picker.id = id;
    for (const attr of ['size', 'class', 'title']) {
        const value = old.getAttribute(attr);
        if (value !== null) picker.setAttribute(attr, value);
    }
    if (old.disabled) picker.disabled = true;
    picker.setAttribute('value', selectedValue);
    const selected = items.find(it => it.value === selectedValue);
    if (selected) {
        // UXP іноді лишає trigger порожнім навіть за правильного value.
        // label/placeholder дають той самий видимий текст як безпечний fallback.
        picker.setAttribute('label', selected.label);
        picker.setAttribute('placeholder', selected.label);
        // «Sunburst» і «Flare» самі по собі нічого не пояснюють, а місця під
        // окремий підпис у 230-піксельній панелі немає — тому підказка живе в
        // title пікера. Пункти sp-menu-item власного title в UXP не мають.
        if (selected.title) picker.setAttribute('title', selected.title);
    }

    const menu = document.createElement('sp-menu');
    menu.setAttribute('slot', 'options');
    for (const it of items) {
        const item = document.createElement('sp-menu-item');
        item.setAttribute('value', it.value);
        item.textContent = it.label;
        if (it.value === selectedValue) {
            item.setAttribute('selected', '');
            item.selected = true;
        }
        menu.appendChild(item);
    }
    picker.appendChild(menu);
    old.replaceWith(picker);
    picker.value = selectedValue;
    return picker;
}

module.exports = { el, clear, fill, iconButton, textButton, button, setDisabled, fillPicker };

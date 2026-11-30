'use strict';

/**
 * Залишає видимою лише гілку дерева, що містить активний шар.
 *
 * Видимість змінюється тільки на дублікаті документа. На відміну від
 * видалення верхньорівневих шарів, це коректно працює, коли активний шар
 * вкладений у групу: група та її предки лишаються видимими, сусідні гілки — ні.
 *
 * @returns {boolean} чи знайдено keepId у цій гілці
 */
function isolateLayerTree(layers, keepId) {
    let found = false;
    for (const layer of Array.from(layers || [])) {
        let inKeptBranch = layer.id === keepId;

        if (!inKeptBranch) {
            let children = [];
            try { children = layer.layers ? Array.from(layer.layers) : []; } catch (e) {}
            if (children.length) inKeptBranch = isolateLayerTree(children, keepId);
        }

        // Це виконується на копії документа. Помилку не ковтаємо: краще
        // скасувати захоплення, ніж непомітно відправити провайдеру весь макет.
        layer.visible = inKeptBranch;
        if (inKeptBranch) found = true;
    }
    return found;
}

/**
 * Шар позначок для OpenAI `markup` (2026-11-30).
 *
 * Людина малює стрілки й обводи на окремому шарі з назвою «markup» або
 * «позначки» (можна з префіксом «ExactFill»). Його пікселі їдуть окремим
 * прозорим PNG поверх входу, а у сам вхід не потрапляють.
 *
 * Шукаємо за НАЗВОЮ, а не за id: на дублікаті документа (шлях захоплення
 * через копію) id шарів не гарантовано збігаються, а назва — так.
 * Прихований шар — це рішення людини «зараз без позначок», тому береться
 * лише видимий шар у видимій гілці.
 *
 * ⚠️ \b у JS не бачить меж кириличних слів, тому межу задаємо явно.
 */
const MARKUP_NAME = /^\s*(?:exactfill[\s:_-]*)?(?:markup|позначки)(?=$|[\s\d_.,:;()-])/i;

const isMarkupName = name => MARKUP_NAME.test(String(name || ''));

/** Перший видимий шар позначок у видимій гілці, або null. */
function findMarkupLayer(layers) {
    for (const layer of Array.from(layers || [])) {
        let visible = true;
        try { visible = layer.visible !== false; } catch (e) {}
        if (!visible) continue;
        let children = [];
        try { children = layer.layers ? Array.from(layer.layers) : []; } catch (e) {}
        if (!children.length && isMarkupName(layer.name)) return layer;
        const inner = children.length ? findMarkupLayer(children) : null;
        if (inner) return inner;
    }
    return null;
}

/**
 * Ховає всі шари позначок (на дублікаті документа). Повертає їх кількість.
 * Прихованість ставимо на кожен збіг, а не на перший: два шари «позначки»
 * в одному документі — не помилка людини, щоб через неї стрілки потрапили у вхід.
 */
function hideMarkupLayers(layers) {
    let hidden = 0;
    for (const layer of Array.from(layers || [])) {
        let children = [];
        try { children = layer.layers ? Array.from(layer.layers) : []; } catch (e) {}
        if (children.length) { hidden += hideMarkupLayers(children); continue; }
        if (isMarkupName(layer.name) && layer.visible !== false) {
            layer.visible = false;
            hidden++;
        }
    }
    return hidden;
}

module.exports = { isolateLayerTree, findMarkupLayer, hideMarkupLayers, isMarkupName };

// ==UserScript==
// @name         CRM QA Checker
// @namespace    http://tampermonkey.net/
// @version      4.0
// @description  QA перевірка CRM темплейтів: теги, subject, текст, арти з Jira
// @author       QA Team
// @match        https://thiscrm.co/admin/crm/email/edit/*
// @match        https://thiscrm.co/admin/crm/web-push/edit/*
// @match        https://thiscrm.co/admin/crm/sms/edit/*
// @match        https://thiscrm.co/admin/crm/telegram/edit/*
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      thiscrm.co
// @connect      jira7.l0l0.co
// ==/UserScript==

(function () {
    'use strict';

    // ================================================================
    //  CONSTANTS
    // ================================================================

    const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

    // ================================================================
    //  UTILS
    // ================================================================

    function parseDayFromText(text) {
        const lower = (text || '').toLowerCase();
        return DAYS.find(d => lower.includes(d)) || null;
    }

    function parseTags(str) {
        return (str || '').split(',').map(t => t.trim()).filter(Boolean).sort();
    }

    function tagsEqual(a, b) {
        return parseTags(a).join(',') === parseTags(b).join(',');
    }

    // Remove ALL macro keys [KEY:...] and {placeholder} and emojis before comparison.
    // This handles: [USERNAME_RU:%name_ru%, 1| 1], [CURRENCY_HTML:EUR,20 €|GBP,20 £], {username}, etc.
    function stripMacros(str) {
        return (str || '')
            .replace(/\[[^\]]+\]/g, '')             // [ANY_KEY:value]
            .replace(/\{[^}]+\}/g, '')               // {placeholder}
            .replace(/[\u{1F000}-\u{1FFFF}]/gu, '') // emoji range 1
            .replace(/[☀-⟿]/g, '')          // emoji range 2 (symbols)
            .replace(/\s+/g, ' ')
            .trim();
    }

    function stripHtml(html) {
        const d = document.createElement('div');
        d.innerHTML = html || '';
        return (d.textContent || d.innerText || '').replace(/\s+/g, ' ').trim();
    }

    function esc(str) {
        return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // ================================================================
    //  DOCUMENT BLOCK PARSER
    // ================================================================

    function parseDocBlocks(raw) {
        const blocks = raw.split(/={3,}/).map(b => b.trim()).filter(Boolean);
        return blocks.map(block => {
            const obj = {};
            const lines = block.split('\n');
            let currentKey = null;
            let multiLines = [];

            const flush = () => {
                if (currentKey) obj[currentKey] = multiLines.join('\n').trim();
            };

            for (const line of lines) {
                if (line.startsWith('::')) {
                    flush();
                    multiLines = [];
                    const colon2 = line.indexOf(':', 2);
                    if (colon2 === -1) { currentKey = null; continue; }
                    currentKey = line.slice(2, colon2).trim().toLowerCase();
                    const val = line.slice(colon2 + 1).trim();
                    if (val) multiLines.push(val);
                } else if (currentKey) {
                    multiLines.push(line);
                }
            }
            flush();

            obj._day = parseDayFromText(obj.segment || '');
            return obj;
        });
    }

    // ================================================================
    //  PAGE TYPE DETECTION & FIELD READERS
    // ================================================================

    function detectPageType() {
        const p = window.location.pathname;
        if (p.includes('/email/edit/')) return 'email';
        if (p.includes('/web-push/edit/')) return 'push';
        if (p.includes('/sms/edit/')) return 'sms';
        if (p.includes('/telegram/edit/')) return 'telegram';
        return 'unknown';
    }

    function getCKEditorHtml() {
        // Try CKEDITOR global — iterate all instances, pick largest body
        if (window.CKEDITOR) {
            let best = '';
            for (const key of Object.keys(CKEDITOR.instances)) {
                const data = CKEDITOR.instances[key].getData() || '';
                if (data.length > best.length) best = data;
            }
            if (best) return best;
        }
        // Fallback: CKEditor iframe
        for (const f of document.querySelectorAll('iframe.cke_wysiwyg_frame')) {
            const html = f.contentDocument?.body?.innerHTML;
            if (html && html.length > 50) return html;
        }
        return '';
    }

    // Extract the main art image URL from CKEditor HTML.
    // CKEditor stores original URL in data-cke-saved-src, which is more reliable than src.
    function extractArtUrlFromHtml(html) {
        // Try data-cke-saved-src first
        const m1 = html.match(/data-cke-saved-src="(https?:\/\/thiscrm\.co\/[^"]+\.(?:png|jpg|jpeg|gif|webp))"/i);
        if (m1) return m1[1];
        // Fallback to src with thiscrm.co upload path
        const m2 = html.match(/src="(https?:\/\/thiscrm\.co\/upload\/[^"]+\.(?:png|jpg|jpeg|gif|webp))"/i);
        if (m2) return m2[1];
        // Last resort: any img src in body
        const m3 = html.match(/<img[^>]+src="(https?:\/\/[^"]+\.(?:png|jpg|jpeg|gif|webp))"/i);
        if (m3) return m3[1];
        return null;
    }

    function readEmailPage() {
        const name = document.querySelector('#name')?.value || '';
        const tags = document.querySelector('#email_tags')?.value || '';
        const subject = document.querySelector('#subject_en')?.value || '';
        const bodyHtml = getCKEditorHtml();
        const bodyText = stripHtml(bodyHtml);
        const artUrl = extractArtUrlFromHtml(bodyHtml);
        return { name, tags, subject, bodyText, bodyHtml, artUrl };
    }

    function readPushPage() {
        const name = document.querySelector('#name')?.value || '';
        const tags =
            document.querySelector('#tags')?.value ||
            document.querySelector('input[name="tags"]')?.value ||
            document.querySelector('#w_tags input')?.value || '';
        const title = document.querySelector('#title_en')?.value || '';
        const imgName = document.querySelector('#img_name')?.value || '';
        // Push body: try CKEditor, then raw textarea
        const bodyHtml = getCKEditorHtml();
        const message = bodyHtml ? stripHtml(bodyHtml) : (document.querySelector('#message_en')?.value || '');
        return { name, tags, title, message, imgName };
    }

    function readSmsPage() {
        const name = document.querySelector('#name')?.value || '';
        const tags = document.querySelector('#tags')?.value || document.querySelector('input[name="tags"]')?.value || '';
        const text = document.querySelector('#text_en')?.value || document.querySelector('textarea[name="text_en"]')?.value || '';
        return { name, tags, text };
    }

    function readTelegramPage() {
        const name = document.querySelector('#name')?.value || '';
        const tags = document.querySelector('#tags')?.value || document.querySelector('input[name="tags"]')?.value || '';
        const bodyHtml = getCKEditorHtml();
        const text = bodyHtml ? stripHtml(bodyHtml) : (document.querySelector('#text_en')?.value || '');
        const imgName = document.querySelector('#img_name')?.value || '';
        return { name, tags, text, imgName };
    }

    function readCurrentPage() {
        const type = detectPageType();
        const readers = { email: readEmailPage, push: readPushPage, sms: readSmsPage, telegram: readTelegramPage };
        const reader = readers[type];
        return reader ? { type, ...reader() } : { type };
    }

    // ================================================================
    //  BLOCK MATCHING
    // ================================================================

    function findBlock(blocks, day, crmTags) {
        // Prefer: same day + same tags
        let hit = blocks.find(b => b._day === day && b.tags && tagsEqual(b.tags, crmTags));
        // Fallback: same day only
        if (!hit) hit = blocks.find(b => b._day === day);
        return hit || null;
    }

    // ================================================================
    //  CHECK FUNCTIONS
    // ================================================================

    function chkTags(crmTags, docTags) {
        const ok = tagsEqual(crmTags, docTags);
        return { label: 'Tags', status: ok ? 'pass' : 'fail', crm: crmTags, doc: docTags };
    }

    // Compare subject/title, skipping all [KEY:...] and {placeholder} macros.
    function chkSubject(crmVal, docVal, label) {
        const crmClean = stripMacros(crmVal).toLowerCase();
        const docClean = stripMacros(docVal).toLowerCase();

        // Extract meaningful words (>3 chars) from doc after stripping macros
        const docWords = docClean.split(/[\s,]+/).filter(w => w.length > 3);
        const missing = docWords.filter(w => !crmClean.includes(w));
        const status = missing.length === 0 ? 'pass' : missing.length <= 1 ? 'warn' : 'fail';

        return {
            label,
            status,
            crm: crmVal,
            doc: docVal,
            note: missing.length > 0
                ? `Не знайдено слова: ${missing.join(', ')} (порівняння без макросів)`
                : 'Ключові слова збігаються (макроси пропущені)',
        };
    }

    // Compare body text sentence by sentence, stripping ALL macros from both sides.
    function chkText(crmText, docText, label) {
        const crmClean = stripMacros(crmText).toLowerCase();
        const docClean = stripMacros(docText).toLowerCase();

        // Split doc text into sentences
        const sentences = docClean
            .split(/[.!?\n]/)
            .map(s => s.replace(/\s+/g, ' ').trim())
            .filter(s => s.length >= 10);

        if (!sentences.length) {
            return { label, status: 'warn', note: 'Не вдалось розбити текст на речення' };
        }

        const details = sentences.map(s => {
            // Use first 25 chars as anchor — robust to minor formatting diffs
            const anchor = s.slice(0, 25).replace(/\s+/g, ' ').trim();
            return { phrase: s.slice(0, 75), found: crmClean.includes(anchor) };
        });

        const passed = details.filter(d => d.found).length;
        const total = details.length;
        const status = passed === total ? 'pass' : passed >= total * 0.7 ? 'warn' : 'fail';

        return {
            label,
            status,
            note: `${passed}/${total} речень знайдено (макроси ${passed < total ? '[KEY:...] / {placeholder}' : ''} пропущені)`,
            details,
        };
    }

    // Push only: compare img_name field with expected FTD-2(day).png
    function chkArtFilename(crmVal, day, template) {
        if (!crmVal) return { label: 'Art filename', status: 'warn', note: 'Поле img_name порожнє' };
        const expected = template.replace('{day}', day);
        const ok = crmVal.toLowerCase().includes(expected.toLowerCase());
        return { label: 'Art filename', status: ok ? 'pass' : 'fail', crm: crmVal, doc: expected + '.png' };
    }

    // ================================================================
    //  IMAGE HASH COMPARISON (Email art)
    // ================================================================

    function fetchArrayBuffer(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                responseType: 'arraybuffer',
                withCredentials: true,
                onload: r => resolve(r.response),
                onerror: () => reject(`Не вдалось завантажити: ${url}`),
            });
        });
    }

    async function sha256hex(buffer) {
        const hashBuf = await crypto.subtle.digest('SHA-256', buffer);
        return Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    async function chkArtHash(crmArtUrl, jiraArtUrl, jiraFilename) {
        if (!crmArtUrl) return { label: 'Art (хеш)', status: 'warn', note: 'Арт не знайдено в темплейті' };
        if (!jiraArtUrl) return { label: 'Art (хеш)', status: 'skip', note: 'Jira арт не передано' };

        try {
            const [crmBuf, jiraBuf] = await Promise.all([
                fetchArrayBuffer(crmArtUrl),
                fetchArrayBuffer(jiraArtUrl),
            ]);

            const [crmHash, jiraHash] = await Promise.all([sha256hex(crmBuf), sha256hex(jiraBuf)]);
            const ok = crmHash === jiraHash;

            return {
                label: 'Art (SHA-256)',
                status: ok ? 'pass' : 'fail',
                crm: crmHash.slice(0, 16) + '…',
                doc: jiraHash.slice(0, 16) + '…',
                note: ok ? `✓ Хеші збігаються — ${jiraFilename}` : `✗ Хеші відрізняються! CRM та Jira мають різні файли`,
                crmArtUrl,
                jiraArtUrl,
            };
        } catch (e) {
            return { label: 'Art (SHA-256)', status: 'warn', note: `Не вдалось порівняти: ${e}` };
        }
    }

    // ================================================================
    //  JIRA INTEGRATION
    // ================================================================

    function jiraGet(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers: { Accept: 'application/json' },
                withCredentials: true,
                onload: r => {
                    try { resolve(JSON.parse(r.responseText)); }
                    catch { reject('Помилка парсингу відповіді Jira'); }
                },
                onerror: () => reject('Помилка мережі (Jira)'),
            });
        });
    }

    async function fetchJiraArt(jiraUrl, day, artTpl) {
        if (!jiraUrl) return null;

        const keyMatch = jiraUrl.match(/browse\/([A-Z]+-\d+)/i);
        if (!keyMatch) return null;

        const base = jiraUrl.split('/browse/')[0];
        try {
            const data = await jiraGet(`${base}/rest/api/2/issue/${keyMatch[1]}?fields=attachment,summary`);
            const attachments = data.fields?.attachment || [];

            const expected = artTpl.replace('{day}', day) + '.png';
            const found = attachments.find(a => a.filename.toLowerCase() === expected.toLowerCase());

            return found ? { url: found.content, filename: found.filename, size: found.size, allFiles: attachments.map(a => a.filename) }
                         : { url: null, filename: null, allFiles: attachments.map(a => a.filename) };
        } catch {
            return null;
        }
    }

    // ================================================================
    //  STYLES
    // ================================================================

    GM_addStyle(`
        #qa-btn {
            position: fixed; bottom: 24px; right: 24px; z-index: 999999;
            background: #2563eb; color: #fff; border: none; border-radius: 50%;
            width: 52px; height: 52px; font-size: 22px; cursor: pointer;
            box-shadow: 0 4px 16px rgba(0,0,0,.4); transition: transform .15s;
        }
        #qa-btn:hover { transform: scale(1.1); }
        #qa-panel {
            position: fixed; top: 16px; right: 16px; width: 490px; max-height: 92vh;
            background: #1e1e2e; color: #cdd6f4; border-radius: 14px;
            box-shadow: 0 8px 40px rgba(0,0,0,.6); z-index: 999998;
            display: flex; flex-direction: column; font-family: 'Consolas', monospace;
            font-size: 12px; overflow: hidden;
        }
        #qa-panel.hidden { display: none; }
        .qh {
            background: #313244; padding: 12px 16px; font-weight: 700; font-size: 14px;
            display: flex; justify-content: space-between; align-items: center; flex-shrink: 0;
        }
        .qh-close { cursor: pointer; opacity: .6; font-size: 18px; line-height: 1; }
        .qh-close:hover { opacity: 1; }
        .qb { padding: 12px; overflow-y: auto; flex: 1; }
        .qig { margin-bottom: 10px; }
        .qig label { display: block; margin-bottom: 4px; font-size: 11px; opacity: .65; }
        .qig textarea, .qig input {
            width: 100%; box-sizing: border-box; background: #313244;
            border: 1px solid #45475a; border-radius: 6px; color: #cdd6f4;
            padding: 7px 9px; font-family: inherit; font-size: 12px; resize: vertical;
        }
        .qig textarea:focus, .qig input:focus { outline: none; border-color: #89b4fa; }
        .qrun {
            width: 100%; background: #2563eb; color: #fff; border: none; border-radius: 7px;
            padding: 10px; cursor: pointer; font-size: 13px; font-weight: 700;
            margin-bottom: 12px; transition: background .15s;
        }
        .qrun:hover { background: #1d4ed8; }
        .qrun:disabled { opacity: .5; cursor: default; }
        .qres { display: flex; flex-direction: column; gap: 8px; }
        .qi { background: #313244; border-radius: 8px; padding: 10px; border-left: 4px solid #6c7086; }
        .qi.pass { border-left-color: #a6e3a1; }
        .qi.fail { border-left-color: #f38ba8; }
        .qi.warn { border-left-color: #fab387; }
        .qi.skip, .qi.error { border-left-color: #6c7086; opacity: .7; }
        .qi-hdr { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
        .qi-lbl { font-weight: 700; font-size: 13px; }
        .qbadge { padding: 2px 9px; border-radius: 20px; font-size: 11px; font-weight: 700; }
        .qbadge.pass { background: #a6e3a1; color: #1e1e2e; }
        .qbadge.fail { background: #f38ba8; color: #1e1e2e; }
        .qbadge.warn { background: #fab387; color: #1e1e2e; }
        .qbadge.skip, .qbadge.error { background: #6c7086; color: #fff; }
        .qrow { display: flex; gap: 6px; margin-top: 4px; }
        .qcol { flex: 1; min-width: 0; }
        .qcol-lbl { font-size: 10px; opacity: .55; margin-bottom: 2px; }
        .qcol-val {
            background: #1e1e2e; border-radius: 4px; padding: 4px 7px;
            font-size: 11px; word-break: break-all;
        }
        .qnote { margin-top: 6px; font-size: 11px; opacity: .75; }
        .qphrase { display: flex; align-items: flex-start; gap: 6px; margin-top: 3px; font-size: 11px; }
        .qphrase-ic { flex-shrink: 0; width: 14px; }
        .qpreviews { display: flex; gap: 8px; margin-top: 8px; }
        .qpreviews > div { flex: 1; }
        .qpreviews img { max-width: 100%; border-radius: 5px; border: 2px solid #45475a; display: block; }
        .qpreviews img.match { border-color: #a6e3a1; }
        .qpreviews img.mismatch { border-color: #f38ba8; }
        .qfiles { margin-top: 5px; font-size: 11px; opacity: .65; }
        .qmatch {
            background: #313244; border-radius: 6px; padding: 8px 10px;
            margin-bottom: 10px; font-size: 11px;
        }
        .qmatch strong { color: #89b4fa; }
        .qsummary { font-weight: 700; padding: 6px 2px; font-size: 13px; margin-bottom: 4px; }
    `);

    // ================================================================
    //  RENDER
    // ================================================================

    const STATUS_LABEL = { pass: '✓ OK', fail: '✗ FAIL', warn: '⚠ WARN', skip: '— SKIP', error: '⚠ ERROR' };

    function renderCheck(c) {
        let html = `<div class="qi ${c.status}">
            <div class="qi-hdr">
                <span class="qi-lbl">${esc(c.label)}</span>
                <span class="qbadge ${c.status}">${STATUS_LABEL[c.status] || c.status}</span>
            </div>`;

        if (c.crm !== undefined || c.doc !== undefined) {
            html += '<div class="qrow">';
            if (c.crm !== undefined) html += `<div class="qcol"><div class="qcol-lbl">CRM</div><div class="qcol-val">${esc(c.crm)}</div></div>`;
            if (c.doc !== undefined) html += `<div class="qcol"><div class="qcol-lbl">Документ</div><div class="qcol-val">${esc(c.doc)}</div></div>`;
            html += '</div>';
        }

        if (c.note) html += `<div class="qnote">${esc(c.note)}</div>`;

        if (c.details?.length) {
            html += c.details.map(d =>
                `<div class="qphrase"><span class="qphrase-ic">${d.found ? '✓' : '✗'}</span><span>${esc(d.phrase)}…</span></div>`
            ).join('');
        }

        // Art previews side by side
        if (c.crmArtUrl || c.jiraArtUrl) {
            const cls = c.status === 'pass' ? 'match' : 'mismatch';
            html += '<div class="qpreviews">';
            if (c.crmArtUrl) html += `<div><div class="qcol-lbl">CRM</div><img src="${esc(c.crmArtUrl)}" class="${cls}" /></div>`;
            if (c.jiraArtUrl) html += `<div><div class="qcol-lbl">Jira</div><img src="${esc(c.jiraArtUrl)}" class="${cls}" /></div>`;
            html += '</div>';
        }

        if (c.jiraFiles?.length) {
            html += `<div class="qfiles">Файли в Jira: ${c.jiraFiles.map(esc).join(', ')}</div>`;
        }

        html += '</div>';
        return html;
    }

    // ================================================================
    //  BUILD UI
    // ================================================================

    const btn = document.createElement('button');
    btn.id = 'qa-btn';
    btn.textContent = '🔍';
    btn.title = 'CRM QA Checker';
    document.body.appendChild(btn);

    const panel = document.createElement('div');
    panel.id = 'qa-panel';
    panel.classList.add('hidden');
    panel.innerHTML = `
        <div class="qh">
            <span>🔍 CRM QA Checker v4</span>
            <span class="qh-close" id="qa-x">✕</span>
        </div>
        <div class="qb">
            <div class="qig">
                <label>Текст з документу — один або кілька блоків (розділювач: =======)</label>
                <textarea id="qa-doc" rows="7" placeholder="::Tags: s_your,t_%_1high_st_wag&#10;::Segment: Day 2 Monday (Count of deposits = 1)&#10;::Subject: {username}, 100% on deposit for you&#10;::preheader: Activate the offer now!&#10;::text: Congratulations! ...&#10;=======&#10;::Tags: s_take,..."></textarea>
            </div>
            <div class="qig">
                <label>Jira URL</label>
                <input id="qa-jira" type="text" placeholder="https://jira7.l0l0.co/browse/DES-37391" />
            </div>
            <div class="qig">
                <label>Шаблон назви арту <small style="opacity:.6">({day} → monday, tuesday…)</small></label>
                <input id="qa-art-tpl" type="text" value="FTD-2({day})" />
            </div>
            <button class="qrun" id="qa-run">▶ Запустити перевірку</button>
            <div class="qres" id="qa-out"></div>
        </div>
    `;
    document.body.appendChild(panel);

    btn.addEventListener('click', () => panel.classList.toggle('hidden'));
    document.getElementById('qa-x').addEventListener('click', () => panel.classList.add('hidden'));

    // Persist across page loads
    const docTA = document.getElementById('qa-doc');
    const jiraIn = document.getElementById('qa-jira');
    const artTplIn = document.getElementById('qa-art-tpl');

    docTA.value = GM_getValue('qa_doc', '');
    jiraIn.value = GM_getValue('qa_jira', '');
    artTplIn.value = GM_getValue('qa_art_tpl', 'FTD-2({day})');

    docTA.addEventListener('input', () => GM_setValue('qa_doc', docTA.value));
    jiraIn.addEventListener('input', () => GM_setValue('qa_jira', jiraIn.value));
    artTplIn.addEventListener('input', () => GM_setValue('qa_art_tpl', artTplIn.value));

    // ================================================================
    //  RUN QA
    // ================================================================

    document.getElementById('qa-run').addEventListener('click', async () => {
        const out = document.getElementById('qa-out');
        const runBtn = document.getElementById('qa-run');
        out.innerHTML = '<div style="opacity:.6;padding:8px">⏳ Перевіряємо…</div>';
        runBtn.disabled = true;

        try {
            const rawDoc = docTA.value.trim();
            const jiraUrl = jiraIn.value.trim();
            const artTpl = artTplIn.value.trim() || 'FTD-2({day})';

            if (!rawDoc) {
                out.innerHTML = '<div style="color:#f38ba8;padding:8px">⚠ Вставте текст документу</div>';
                return;
            }

            const page = readCurrentPage();
            if (page.type === 'unknown') {
                out.innerHTML = '<div style="color:#f38ba8;padding:8px">⚠ Невідомий тип сторінки</div>';
                return;
            }

            const blocks = parseDocBlocks(rawDoc);
            if (!blocks.length) {
                out.innerHTML = '<div style="color:#f38ba8;padding:8px">⚠ Не вдалось розпарсити документ</div>';
                return;
            }

            const day = parseDayFromText(page.name);
            if (!day) {
                out.innerHTML = `<div style="color:#fab387;padding:8px">⚠ Не вдалось визначити день з назви: "${esc(page.name)}"</div>`;
                return;
            }

            const block = findBlock(blocks, day, page.tags || '');
            if (!block) {
                out.innerHTML = `<div style="color:#f38ba8;padding:8px">✗ Блок для дня "${day}" з тегами "${esc(page.tags)}" не знайдено</div>`;
                return;
            }

            // Fetch Jira art info while building checks
            const jiraArtPromise = jiraUrl ? fetchJiraArt(jiraUrl, day, artTpl) : Promise.resolve(null);

            const checks = [];

            // 1. Tags
            checks.push(chkTags(page.tags || '', block.tags || ''));

            // 2. Subject / Title
            if (page.type === 'email') {
                checks.push(chkSubject(page.subject || '', block.subject || '', 'Subject en'));
            } else if (page.type === 'push') {
                checks.push(chkSubject(page.title || '', block.subject || block.title || '', 'Title en'));
            }

            // 3. Preheader — show for manual check (usually hidden text in HTML)
            if (page.type === 'email' && block.preheader) {
                checks.push({
                    label: 'Preheader',
                    status: 'warn',
                    doc: block.preheader,
                    note: 'Перевір preheader вручну — він прихований у HTML темплейту',
                });
            }

            // 4. Body text — strip ALL macros from both sides before comparing
            const crmBodyText = page.bodyText || page.message || page.text || '';
            const docBodyText = block.text || '';
            if (crmBodyText && docBodyText) {
                checks.push(chkText(crmBodyText, docBodyText, 'Body text'));
            } else if (!crmBodyText) {
                checks.push({ label: 'Body text', status: 'warn', note: 'Не вдалось зчитати текст з CRM (CKEditor ще не завантажений?)' });
            }

            // 5. Art checks
            const jiraArt = await jiraArtPromise;

            if (page.type === 'push') {
                // Push: compare img_name filename with expected
                checks.push(chkArtFilename(page.imgName || '', day, artTpl));

                // Also show Jira art info
                if (jiraArt) {
                    checks.push(jiraArt.url
                        ? { label: 'Jira Art', status: 'pass', note: `✓ ${jiraArt.filename} (${Math.round(jiraArt.size / 1024)} KB)`, jiraArtUrl: jiraArt.url }
                        : { label: 'Jira Art', status: 'fail', note: `Файл FTD-2(${day}).png не знайдено в Jira`, jiraFiles: jiraArt.allFiles }
                    );
                }
            } else if (page.type === 'email') {
                // Email: hash compare CRM art vs Jira art
                if (jiraArt) {
                    if (!jiraArt.url) {
                        checks.push({
                            label: 'Art (Jira)',
                            status: 'fail',
                            note: `Файл FTD-2(${day}).png не знайдено в Jira`,
                            jiraFiles: jiraArt.allFiles,
                        });
                    } else {
                        // Hash compare
                        const hashCheck = await chkArtHash(page.artUrl, jiraArt.url, jiraArt.filename);
                        checks.push(hashCheck);
                    }
                } else if (!jiraUrl) {
                    // No Jira URL — just show the art from CRM
                    if (page.artUrl) {
                        checks.push({ label: 'Art (CRM)', status: 'warn', note: 'Jira URL не вказано — перевір арт візуально', crmArtUrl: page.artUrl });
                    } else {
                        checks.push({ label: 'Art (CRM)', status: 'warn', note: 'Арт не знайдено в тілі темплейту' });
                    }
                }
            }

            // Build output
            const failed = checks.filter(c => c.status === 'fail').length;
            const passed = checks.filter(c => c.status === 'pass').length;
            const summaryColor = failed > 0 ? '#f38ba8' : passed === checks.length ? '#a6e3a1' : '#fab387';

            let html = `<div class="qmatch">
                <strong>Блок:</strong> ${esc(block.segment || '—')}<br>
                <strong>Теги:</strong> ${esc(block.tags || '—')} &nbsp;|&nbsp; <strong>День:</strong> ${day} &nbsp;|&nbsp; <strong>Тип:</strong> ${page.type}
            </div>`;
            html += `<div class="qsummary" style="color:${summaryColor}">
                ${failed > 0 ? `✗ ${failed} помилок` : '✓ Все OK'} &nbsp;·&nbsp; ${passed}/${checks.length} перевірок пройдено
            </div>`;
            html += checks.map(renderCheck).join('');

            out.innerHTML = html;
        } catch (e) {
            out.innerHTML = `<div style="color:#f38ba8;padding:8px">⚠ Помилка: ${esc(String(e))}</div>`;
        } finally {
            runBtn.disabled = false;
        }
    });

})();

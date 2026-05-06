// ==UserScript==
// @name         CRM QA Checker
// @namespace    http://tampermonkey.net/
// @version      3.0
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

    // Strip [CRM_MACRO:...] and {placeholder} and emojis for comparison
    function stripPlaceholders(str) {
        return (str || '')
            .replace(/\[[^\]]+\]/g, '')
            .replace(/\{[^}]+\}/g, '')
            .replace(/[\u{1F300}-\u{1FAFF}]/gu, '')
            .replace(/[☀-⟿]/g, '')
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
    // Supports format:
    //   ::Tags: value
    //   ::Subject: value
    //   ::text: multiline until ======= or end
    //   ======= (block separator)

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

            // Extract day from ::segment field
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

    function getCKEditorText(instanceName) {
        // Try CKEDITOR global instances
        if (window.CKEDITOR) {
            if (CKEDITOR.instances[instanceName]) {
                return stripHtml(CKEDITOR.instances[instanceName].getData());
            }
            // Try any instance that matches
            for (const key of Object.keys(CKEDITOR.instances)) {
                if (key.toLowerCase().includes(instanceName.toLowerCase())) {
                    return stripHtml(CKEDITOR.instances[key].getData());
                }
            }
            // Return first instance as fallback
            const keys = Object.keys(CKEDITOR.instances);
            if (keys.length > 0) {
                return stripHtml(CKEDITOR.instances[keys[0]].getData());
            }
        }
        // Fallback: find CKEditor iframe
        const iframes = document.querySelectorAll('iframe.cke_wysiwyg_frame');
        for (const f of iframes) {
            const html = f.contentDocument?.body?.innerHTML;
            if (html && html.length > 50) return stripHtml(html);
        }
        return '';
    }

    function getCKEditorHtml(instanceName) {
        if (window.CKEDITOR) {
            if (CKEDITOR.instances[instanceName]) return CKEDITOR.instances[instanceName].getData();
            const keys = Object.keys(CKEDITOR.instances);
            if (keys.length > 0) return CKEDITOR.instances[keys[0]].getData();
        }
        const iframes = document.querySelectorAll('iframe.cke_wysiwyg_frame');
        for (const f of iframes) {
            const html = f.contentDocument?.body?.innerHTML;
            if (html && html.length > 50) return html;
        }
        return '';
    }

    function extractArtFilenameFromHtml(html) {
        // Look for image src containing common art patterns
        const matches = [...(html.matchAll(/<img[^>]+src="([^"]+)"/gi))];
        for (const m of matches) {
            const src = m[1];
            if (/ftd/i.test(src)) return src;
        }
        return null;
    }

    function readEmailPage() {
        const name = document.querySelector('#name')?.value || '';
        const tags = document.querySelector('#email_tags')?.value || '';
        const subject = document.querySelector('#subject_en')?.value || '';
        const bodyHtml = getCKEditorHtml('body_en');
        const bodyText = stripHtml(bodyHtml);
        const artSrc = extractArtFilenameFromHtml(bodyHtml);
        return { name, tags, subject, bodyText, artSrc };
    }

    function readPushPage() {
        const name = document.querySelector('#name')?.value || '';
        // Push tags may be #tags or inside #w_tags
        const tags =
            document.querySelector('#tags')?.value ||
            document.querySelector('input[name="tags"]')?.value ||
            document.querySelector('#w_tags input')?.value || '';
        const title = document.querySelector('#title_en')?.value || '';
        const imgName = document.querySelector('#img_name')?.value || '';
        const message = getCKEditorText('message_en') ||
            document.querySelector('#message_en')?.value || '';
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
        const text = getCKEditorText('text_en') || document.querySelector('#text_en')?.value || '';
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

    function chkText(crmText, docText, label) {
        const crmNorm = stripPlaceholders(crmText).toLowerCase();
        const docNorm = stripPlaceholders(docText).toLowerCase();

        // Split doc into sentences, check each in CRM
        const sentences = docNorm
            .split(/[.!?\n]/)
            .map(s => s.replace(/\s+/g, ' ').trim())
            .filter(s => s.length >= 12);

        const details = sentences.map(s => {
            // Check first 25 chars as anchor (robust against minor formatting diffs)
            const anchor = s.slice(0, 25);
            return { phrase: s.slice(0, 70), found: crmNorm.includes(anchor) };
        });

        const passed = details.filter(d => d.found).length;
        const total = details.length;
        const status = total === 0 ? 'warn' : passed === total ? 'pass' : passed >= total * 0.7 ? 'warn' : 'fail';

        return { label, status, note: `${passed}/${total} фраз знайдено`, details };
    }

    function chkSubject(crmVal, docVal, label) {
        const crmNorm = stripPlaceholders(crmVal).toLowerCase();
        const docNorm = stripPlaceholders(docVal).toLowerCase();

        // Extract meaningful words (>3 chars) from doc and check in CRM
        const docWords = docNorm.split(/\s+/).filter(w => w.length > 3);
        const missing = docWords.filter(w => !crmNorm.includes(w));
        const status = missing.length === 0 ? 'pass' : missing.length <= 1 ? 'warn' : 'fail';

        return {
            label,
            status,
            crm: crmVal,
            doc: docVal,
            note: missing.length > 0 ? `Не знайдено: ${missing.join(', ')}` : null,
        };
    }

    function chkArtFilename(crmVal, day, template) {
        if (!crmVal) return { label: 'Art filename', status: 'warn', note: 'Арт не знайдено на сторінці' };
        const expected = template.replace('{day}', day);
        const ok = crmVal.toLowerCase().includes(expected.toLowerCase());
        return { label: 'Art filename', status: ok ? 'pass' : 'fail', crm: crmVal, doc: expected };
    }

    // ================================================================
    //  JIRA INTEGRATION
    // ================================================================

    function jiraApiFetch(url) {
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
                onerror: () => reject('Помилка мережі при запиті до Jira'),
            });
        });
    }

    async function chkJiraArt(jiraUrl, day, template) {
        if (!jiraUrl) return { label: 'Jira Art', status: 'skip', note: 'Jira URL не вказано' };

        const keyMatch = jiraUrl.match(/browse\/([A-Z]+-\d+)/i);
        if (!keyMatch) return { label: 'Jira Art', status: 'fail', note: 'Невірний формат Jira URL' };

        const base = jiraUrl.split('/browse/')[0];
        const issueKey = keyMatch[1];

        try {
            const data = await jiraApiFetch(`${base}/rest/api/2/issue/${issueKey}?fields=attachment,summary`);
            const attachments = data.fields?.attachment || [];

            const expected = template.replace('{day}', day) + '.png';
            const found = attachments.find(a => a.filename.toLowerCase() === expected.toLowerCase());

            if (!found) {
                const ftdFiles = attachments.filter(a => /ftd/i.test(a.filename)).map(a => a.filename);
                return {
                    label: 'Jira Art',
                    status: 'fail',
                    note: `Файл "${expected}" не знайдено в Jira`,
                    jiraFiles: ftdFiles.length ? ftdFiles : attachments.map(a => a.filename),
                };
            }

            return {
                label: 'Jira Art',
                status: 'pass',
                note: `✓ ${found.filename} (${Math.round(found.size / 1024)} KB)`,
                artUrl: found.content,
                filename: found.filename,
            };
        } catch (e) {
            return { label: 'Jira Art', status: 'error', note: String(e) };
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
            box-shadow: 0 4px 16px rgba(0,0,0,.4);
            transition: transform .15s;
        }
        #qa-btn:hover { transform: scale(1.1); }
        #qa-panel {
            position: fixed; top: 16px; right: 16px; width: 480px; max-height: 92vh;
            background: #1e1e2e; color: #cdd6f4; border-radius: 14px;
            box-shadow: 0 8px 40px rgba(0,0,0,.6); z-index: 999998;
            display: flex; flex-direction: column; font-family: 'Consolas', monospace;
            font-size: 12px; overflow: hidden;
        }
        #qa-panel.hidden { display: none; }
        .qh { background: #313244; padding: 12px 16px; font-weight: 700; font-size: 14px;
              display: flex; justify-content: space-between; align-items: center; flex-shrink: 0; }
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
        .qbadge.skip,.qbadge.error { background: #6c7086; color: #fff; }
        .qrow { display: flex; gap: 6px; margin-top: 4px; }
        .qcol { flex: 1; min-width: 0; }
        .qcol-lbl { font-size: 10px; opacity: .55; margin-bottom: 2px; }
        .qcol-val { background: #1e1e2e; border-radius: 4px; padding: 4px 7px; font-size: 11px; word-break: break-all; }
        .qnote { margin-top: 6px; font-size: 11px; opacity: .7; }
        .qphrase { display: flex; align-items: flex-start; gap: 6px; margin-top: 3px; font-size: 11px; }
        .qphrase-ic { flex-shrink: 0; width: 14px; }
        .qart { display: flex; gap: 8px; margin-top: 8px; }
        .qart img { max-width: 100%; border-radius: 5px; border: 1px solid #45475a; }
        .qfiles { margin-top: 5px; font-size: 11px; opacity: .65; }
        .qmatch { background: #313244; border-radius: 6px; padding: 8px 10px; margin-bottom: 10px; font-size: 11px; }
        .qmatch strong { color: #89b4fa; }
        .qerr { color: #f38ba8; padding: 8px; font-size: 12px; }
        .qinfo { color: #a6e3a1; padding: 8px; font-size: 12px; }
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

        if (c.artUrl) {
            html += `<div class="qart"><div><div class="qcol-lbl">Jira: ${esc(c.filename)}</div><img src="${esc(c.artUrl)}" /></div></div>`;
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
            <span>🔍 CRM QA Checker</span>
            <span class="qh-close" id="qa-x">✕</span>
        </div>
        <div class="qb">
            <div class="qig">
                <label>Текст з документу — вставити один або кілька блоків (розділювач: =======)</label>
                <textarea id="qa-doc" rows="7" placeholder="::Tags: s_your,t_%_1high_st_wag&#10;::Segment: Day 2 Monday (Count of deposits = 1)&#10;::Subject: {username}, 100% on deposit for you&#10;::preheader: Activate the offer now!&#10;::text: Congratulations! You've been credited...&#10;=======&#10;::Tags: s_take,..."></textarea>
            </div>
            <div class="qig">
                <label>Jira URL (для перевірки арту)</label>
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

    // Persist values across page loads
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
    //  RUN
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
                out.innerHTML = '<div class="qerr">⚠ Вставте текст документу</div>';
                return;
            }

            const page = readCurrentPage();
            if (page.type === 'unknown') {
                out.innerHTML = '<div class="qerr">⚠ Невідомий тип сторінки</div>';
                return;
            }

            const blocks = parseDocBlocks(rawDoc);
            if (!blocks.length) {
                out.innerHTML = '<div class="qerr">⚠ Не вдалось розпарсити документ</div>';
                return;
            }

            const day = parseDayFromText(page.name);
            if (!day) {
                out.innerHTML = `<div class="qerr">⚠ Не вдалось визначити день з назви: "${esc(page.name)}"</div>`;
                return;
            }

            const block = findBlock(blocks, day, page.tags || '');
            if (!block) {
                out.innerHTML = `<div class="qerr">✗ Блок для дня "${day}" з тегами "${esc(page.tags)}" не знайдено</div>`;
                return;
            }

            // Show matched block info
            let html = `<div class="qmatch">
                <strong>Знайдений блок:</strong> ${esc(block.segment || '—')}<br>
                <strong>Теги:</strong> ${esc(block.tags || '—')}<br>
                <strong>День:</strong> ${day} | <strong>Тип:</strong> ${page.type}
            </div>`;

            const checks = [];

            // Tags
            checks.push(chkTags(page.tags || '', block.tags || ''));

            // Subject / Title (depending on type)
            if (page.type === 'email') {
                checks.push(chkSubject(page.subject || '', block.subject || '', 'Subject en'));
            } else if (page.type === 'push') {
                checks.push(chkSubject(page.title || '', block.subject || block.title || '', 'Title en'));
            }

            // Preheader (email only)
            if (page.type === 'email' && block.preheader) {
                // Preheader is usually in the body HTML as hidden text
                // We report it as info for manual check
                checks.push({
                    label: 'Preheader (ручна перевірка)',
                    status: 'warn',
                    doc: block.preheader,
                    note: 'Порівняйте preheader вручну — він може бути прихований у HTML',
                });
            }

            // Body / Message text
            const crmBodyText = page.type === 'email' ? page.bodyText : (page.message || page.text || '');
            const docBodyText = block.text || '';
            if (crmBodyText && docBodyText) {
                checks.push(chkText(crmBodyText, docBodyText, 'Body text'));
            } else if (!crmBodyText) {
                checks.push({ label: 'Body text', status: 'warn', note: 'Не вдалось зчитати текст з CRM' });
            }

            // Art filename check
            const artValue = page.imgName || page.artSrc || '';
            if (artValue) {
                checks.push(chkArtFilename(artValue, day, artTpl));
            } else if (page.type === 'push') {
                checks.push({ label: 'Art filename', status: 'warn', note: 'Поле img_name порожнє або не знайдено' });
            }

            // Jira art (async)
            const jiraCheck = await chkJiraArt(jiraUrl, day, artTpl);
            checks.push(jiraCheck);

            html += checks.map(renderCheck).join('');

            // Summary line
            const total = checks.length;
            const passed = checks.filter(c => c.status === 'pass').length;
            const failed = checks.filter(c => c.status === 'fail').length;
            const summaryColor = failed > 0 ? '#f38ba8' : passed === total ? '#a6e3a1' : '#fab387';
            html = `<div style="color:${summaryColor};font-weight:700;padding:6px 2px;font-size:13px">
                ${failed > 0 ? `✗ ${failed} помилок` : '✓ Все OK'} | ${passed}/${total} пройдено
            </div>` + html;

            out.innerHTML = html;
        } finally {
            runBtn.disabled = false;
        }
    });

})();

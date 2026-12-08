/* ============================================================
 * Her Lens · 活动横幅（vote-banner.js）
 * 职责：
 *   1. 投票期：从 2026 候选池里【每次刷新随机抽 4 款】铺满左侧拼贴
 *      （不做固定封面：固定几张＝暗示站方在引导投票）
 *   2. 活动结束后：横幅原地切换为「五赛道冠军奖墙」，固定展出最终结果
 *   3. 结果数据本地缓存（结果已定，不必每次全量拉 votes）
 * 与 vote.html 共享同一套 Supabase 配置与取图降级逻辑。
 *
 * 提速怎么做的（不靠写死图片）：
 *   - 候选池（最新 120 条 id/title/cover）缓存进 localStorage，回访直接本地随机，
 *     不查库、不占网络 RTT；池子过期才在后台静默换新。
 *   - 脚本以同步 <script> 紧跟在横幅之后执行（不等 supabase-js 的 98KB 解析）：
 *     图片在解析阶段就发起请求（eager + high），不被画廊几百张图挤到后面。
 *   - 候选池走 PostgREST fetch，不建第二个 supabase 客户端（避免 GoTrue 重复实例告警）。
 *   - 抽中的图 404 → 从池里换下一款（每格最多 3 次），不留空格子。
 *
 * 预览：index.html?bannerResult=1 强制结果态（无真实票数时用演示数据）
 * ============================================================ */
(function () {
    'use strict';

    var SUPABASE_URL = 'https://tydbvpmigvzsnlmsjuby.supabase.co';
    var SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InR5ZGJ2cG1pZ3Z6c25sbXNqdWJ5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE3MjkwMTIsImV4cCI6MjA5NzMwNTAxMn0.AyMX8M24S3biHmmE2DMEPk9Ti93w0VHooQl5ox5YL2g';

    // 活动时间（与 vote_event.sql、vote.html 保持一致）
    var EVENT_YEAR = 2026;
    var EVENT_END_AT = '2027-01-05T23:59:59+08:00';

    // 结果缓存：活动结束后榜单不变，缓存 12h；期间多数访问直接命中本地
    // key 带年份，避免以后办第二届时串数据
    var CACHE_KEY = 'herlens_vote_champions_' + EVENT_YEAR;
    var CACHE_TTL = 12 * 3600 * 1000;

    // 拼贴候选池缓存：只存 id/title/cover（≈120 条 10KB），8h 内不重复查库
    var POOL_KEY = 'herlens_vote_pool_' + EVENT_YEAR;
    var POOL_TTL = 8 * 3600 * 1000;
    // 上次上墙的 4 个 id：只用来避免「连续两次一模一样」，不是固定名单
    var LAST_KEY = 'herlens_vote_picks_' + EVENT_YEAR;

    var AWARDS = [
        { key: 'best_overall',     label: '年度最佳',   emoji: '🏆' },
        { key: 'best_story',       label: '最佳剧情',   emoji: '📖' },
        { key: 'best_gameplay',    label: '最佳玩法',   emoji: '🎮' },
        { key: 'best_art',         label: '最佳美术',   emoji: '🎨' },
        { key: 'most_anticipated', label: '最期待新作', emoji: '⏳' }
    ];

    // 候选硬性条件（与 vote.html / supabase/vote_event.sql 保持一致）：
    // 主角为固定女主 / 双女主 / 动物女主，其余分类一律不入围
    var CANDIDATE_HEROINE_TYPES = ['固定女主', '双女主', '动物女主'];

    /** 拼 PostgREST 的 in.("a","b") —— 只在 CANDIDATE_HEROINE_TYPES 一处维护候选分类 */
    function heroineInClause() {
        return 'in.(' + encodeURIComponent(CANDIDATE_HEROINE_TYPES.map(function (t) {
            return '"' + t + '"';
        }).join(',')) + ')';
    }

    var banner = null, link = null, gridEl = null, titleEl = null;
    var _pool = [];     // 本次剩余候选（已随机打乱），404 时按序补位
    var _onWall = {};   // 已上墙的 id，避免同一款出现两次

    /** 统一的 PostgREST GET（只读公开数据，不需要 supabase 客户端） */
    function restGet(table, query, headers) {
        var url = SUPABASE_URL + '/rest/v1/' + table + (query ? '?' + query : '');
        var h = { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + SUPABASE_ANON_KEY };
        if (headers) { for (var k in headers) h[k] = headers[k]; }
        return fetch(url, { headers: h });
    }

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function isEnded() {
        return Date.now() >= new Date(EVENT_END_AT).getTime();
    }

    // 预览开关：?bannerResult=1 强制展示结果态（站长看效果用）
    function isPreview() {
        try {
            var v = new URLSearchParams(location.search).get('bannerResult');
            return v === '1' || v === 'true';
        } catch (e) { return false; }
    }

    // ---------- 宣传态 ----------

    // 投票期文案 / 结束后降级文案（拿不到结果数据时退回宣传态）
    function applyPromoState() {
        var badge = document.getElementById('voteBannerBadge');
        var cta = document.getElementById('voteBannerCta');
        var sub = document.getElementById('voteBannerSub');
        if (!badge || !cta) return;
        if (isEnded()) {
            badge.textContent = '🏆 结果已公布';
            badge.classList.add('is-ended');
            cta.textContent = '全部结果 →';
            if (sub) sub.textContent = '最终榜单已公布，全部票数公开';
        }
    }

    // ---------- 封面拼贴（每次随机） ----------

    function shuffle(arr) {
        var a = arr.slice();
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a;
    }

    // 池结构版本：候选分类或取数条件变了就 +1，让本机旧缓存当场失效。
    // （缓存 TTL 8h，改完分类后旧缓存还能撑半天，横幅会继续少一类）
    var POOL_VER = 2;

    function readPool() {
        try {
            var o = JSON.parse(localStorage.getItem(POOL_KEY) || 'null');
            if (!o || o.v !== POOL_VER) return null;        // 旧结构直接当没有
            if (!o.rows || o.rows.length < 4) return null;
            return o;
        } catch (e) { return null; }
    }

    function writePool(rows) {
        try {
            localStorage.setItem(POOL_KEY, JSON.stringify({ v: POOL_VER, ts: Date.now(), rows: rows }));
        } catch (e) { /* 配额满就算了 */ }
    }

    function readLast() {
        try {
            var a = JSON.parse(localStorage.getItem(LAST_KEY) || '[]');
            return Array.isArray(a) ? a : [];
        } catch (e) { return []; }
    }

    function writeLast(ids) {
        try { localStorage.setItem(LAST_KEY, JSON.stringify(ids)); } catch (e) { /* ignore */ }
    }

    /**
     * 取候选池。直接走 PostgREST（fetch），不建 supabase 客户端：
     *   ① 只读公开数据，不需要登录态；
     *   ② 建第二个 GoTrue 客户端会让控制台报「Multiple GoTrueClient instances」，
     *      与 app.js 抢 auth 存储（v2.39 的告警按实例数触发，换 storageKey 也去不掉）；
     *   ③ 少一层客户端初始化，冷启动更快。
     * 查询条件与 vote.html / supabase/vote_event.sql 保持一致。
     */
    function fetchPool() {
        var url = SUPABASE_URL + '/rest/v1/games?select=id,title,cover'
            + '&id=not.in.(1,2)'
            + '&heroineType=' + heroineInClause()
            + '&cover=not.is.null'
            + '&isDraft=eq.false'   // 缓冲区（导入/投稿草稿）不进横幅候选
            + '&isReleased=eq.true'
            + '&releaseDate=gte.' + EVENT_YEAR + '-01-01'
            + '&releaseDate=lte.' + EVENT_YEAR + '-12-31'
            + '&order=id.desc'
            // 取满整个候选池（当前 235 款，留余量 400）：原来只取 120 条按 id 倒序，
            // 等于只覆盖最新收录的一半，老 id 的候选（含多数动物女主）永远不会上横幅。
            // 400 条 id/title/cover ≈ 25KB，缓存与本机余量都没问题。
            + '&limit=400';
        return fetch(url, {
            headers: { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + SUPABASE_ANON_KEY }
        }).then(function (r) {
            if (!r.ok) return [];
            return r.json();
        }).then(function (rows) {
            return (rows || []).filter(function (g) { return g && g.cover; });
        }).catch(function () { return []; });
    }

    /** 单格上墙：无 <img> 时现造一个，命中缓存/加载完成再淡入 */
    function setTile(tile, row) {
        if (!tile) return;
        if (!row || !row.cover) { tile.classList.add('tile-empty'); return; }

        var img = tile.querySelector('img');
        if (!img) {
            img = document.createElement('img');
            img.alt = '';
            img.decoding = 'async';
            img.loading = 'eager';
            img.referrerPolicy = 'no-referrer';
            try { img.fetchPriority = 'high'; } catch (e) { /* 老浏览器忽略 */ }
            img.style.transition = 'opacity .3s ease';
            img.style.opacity = '0';
            img.addEventListener('load', function () { img.style.opacity = '1'; });
            tile.appendChild(img);
        }

        tile.classList.remove('tile-empty');
        tile.setAttribute('data-game-id', String(row.id));
        _onWall[String(row.id)] = 1;
        img.addEventListener('error', function onErr() {
            img.removeEventListener('error', onErr);
            healTile(tile);
        });
        img.src = row.cover;
        if (img.complete && img.naturalWidth) img.style.opacity = '1';
    }

    /** 图挂了（404 / 防盗链）→ 从候选池里换一款，最多换 3 次，仍不行就留占位 */
    function healTile(tile) {
        var tries = parseInt(tile.getAttribute('data-heal-tries') || '0', 10);
        if (tries >= 3) { tile.classList.add('tile-empty'); return; }
        var row = null;
        while (_pool.length) {
            var cand = _pool.shift();
            if (!cand || !cand.cover || _onWall[String(cand.id)]) continue;
            row = cand; break;
        }
        if (!row) { tile.classList.add('tile-empty'); return; }
        tile.setAttribute('data-heal-tries', String(tries + 1));
        setTile(tile, row);
    }

    /** 抽 4 款互不相同、且不与上一次完全重复的候选 */
    function pickRows(pool, n) {
        var usable = pool.filter(function (g) { return g && g.cover; });
        if (!usable.length) return [];
        var arr = shuffle(usable);
        var last = readLast();
        if (last.length === n) {
            var same = true;
            for (var i = 0; i < n; i++) {
                if (!arr[i] || String(arr[i].id) !== last[i]) { same = false; break; }
            }
            if (same) arr = shuffle(usable);   // 同一批就再洗一次，别让用户以为图是固定的
        }
        var picks = arr.slice(0, n);
        _pool = arr.slice(n);                   // 余下当 404 备胎
        writeLast(picks.map(function (g) { return String(g.id); }));
        return picks;
    }

    function paintTiles(tiles, pool) {
        _pool = []; _onWall = {};
        var picks = pickRows(pool, tiles.length);
        tiles.forEach(function (tile, i) {
            tile.removeAttribute('data-heal-tries');
            if (picks[i]) setTile(tile, picks[i]);
            else tile.classList.add('tile-empty');
        });
    }

    function markPlaceholders(tiles) {
        tiles.forEach(function (tile) { tile.classList.add('tile-empty'); });
    }

    /**
     * 宣传态填充：本地池优先（0 RTT）→ 没有池才查库（只 120 行≈10KB）。
     * 池子超过 8h 才在后台静默换新，不打断当前画面。
     */
    function fillCoverTiles() {
        if (!banner) return;
        var tiles = banner.querySelectorAll('.vote-banner-tile');
        if (!tiles.length) return;

        var cached = readPool();

        // 解析阶段内联脚本（index.html 里那段）已经贴好 4 张：直接接管，不重画。
        // 重画＝4 个新 URL，白下载一遍，首屏反而更慢。
        if (tilesFilled(tiles)) {
            adoptTiles(tiles, cached && cached.rows);
            if (cached && Date.now() - (cached.ts || 0) > POOL_TTL) refreshPoolQuietly();
            return;
        }

        if (cached) {
            paintTiles(tiles, cached.rows);
            if (Date.now() - (cached.ts || 0) > POOL_TTL) refreshPoolQuietly();
            return;
        }

        fetchPool().then(function (rows) {
            if (rows.length < 4) { markPlaceholders(tiles); return; }
            writePool(rows);
            paintTiles(tiles, rows);
        }).catch(function () { markPlaceholders(tiles); });
    }

    function tilesFilled(tiles) {
        var n = 0;
        Array.prototype.forEach.call(tiles, function (tile) {
            var img = tile.querySelector('img');
            if (img && img.getAttribute('src')) n++;
        });
        return n >= tiles.length;
    }

    /** 接管内联脚本贴好的 4 张：只挂 404 补位，池里剩下的是备胎 */
    function adoptTiles(tiles, rows) {
        _pool = []; _onWall = {};
        // 先把「已上墙的」记下来，再建备胎池 —— 顺序反了补位会挑到墙上那几款
        Array.prototype.forEach.call(tiles, function (tile) {
            var id = tile.getAttribute('data-game-id');
            if (id) _onWall[id] = 1;
        });
        if (rows && rows.length) {
            _pool = shuffle(rows.filter(function (g) {
                return g && g.cover && !_onWall[String(g.id)];
            }));
        }
        Array.prototype.forEach.call(tiles, function (tile) {
            var img = tile.querySelector('img');
            if (!img) return;
            img.addEventListener('error', function onErr() {
                img.removeEventListener('error', onErr);
                healTile(tile);
            });
            // 内联脚本贴图到本脚本执行之间有空档，图可能已经加载完 / 已经失败：
            // 失败的那次 error 事件早就过去了，这里补判一次，别留下破图标
            if (img.complete) {
                if (img.naturalWidth) img.style.opacity = '1';
                else healTile(tile);
            }
        });
    }

    /** 后台换池：只更新缓存，不动已经上墙的 4 张（避免页面闪一下换图） */
    function refreshPoolQuietly() {
        var go = function () {
            fetchPool().then(function (rows) {
                if (rows.length >= 4) writePool(rows);
            }).catch(function () { /* 失败就继续用旧池，8h 后再试 */ });
        };
        if (typeof window.whenPageSettled === 'function') window.whenPageSettled(go, 1500);
        else setTimeout(go, 1500);
    }

    // ---------- 结果态：五赛道冠军榜（横幅位置固定展出） ----------

    // 骨架：1 个主奖位 + 4 个列表位，避免「宣传横幅突然跳成空榜单」
    function renderSkeleton() {
        if (!gridEl) return;
        var rows = AWARDS.slice(1).map(function (a) {
            return '<div class="vbr-row">' +
                '<div class="vbr-thumb"></div>' +
                '<div class="vbr-row-text">' +
                    '<div class="vbr-award">' + a.emoji + ' ' + a.label + '</div>' +
                    '<div class="vbr-game">统计中…</div>' +
                '</div></div>';
        }).join('');
        gridEl.innerHTML =
            '<div class="vbr-main">' +
                '<div class="vbr-main-grad"></div>' +
                '<div class="vbr-main-info">' +
                    '<span class="vbr-main-award">' + AWARDS[0].emoji + ' ' + AWARDS[0].label + '</span>' +
                    '<span class="vbr-main-game">统计中…</span>' +
                '</div>' +
            '</div>' +
            '<div class="vbr-list">' + rows + '</div>';
    }

    /**
     * 渲染冠军榜：左「年度最佳」竖版立封，右 4 个奖项双列。
     * items: [{ key, title, cover }]，按 AWARDS 顺序，缺失项为 null / 缺字段。
     */
    function renderResult(items) {
        if (!gridEl) return;
        items = items || [];

        var main = items[0] || null;
        var mainCover = main && main.cover;
        var mainAwardTxt = AWARDS[0].emoji + ' ' + AWARDS[0].label +
            (main && main.votes > 0 ? ' · ' + main.votes + ' 票' : '');
        var mainHtml =
            '<div class="vbr-main' + (mainCover ? '' : ' is-empty') + '">' +
                (mainCover ? '<img src="' + esc(mainCover) + '" alt="" loading="eager" fetchpriority="high" decoding="async" referrerpolicy="no-referrer" />' : '') +
                '<div class="vbr-main-grad"></div>' +
                '<div class="vbr-main-info">' +
                    '<span class="vbr-main-award">' + mainAwardTxt + '</span>' +
                    '<span class="vbr-main-game">' + esc(main && main.title ? main.title : '待定') + '</span>' +
                '</div>' +
            '</div>';

        // 固定 4 行，缺失的赛道也占位（保持版式稳定）
        var rows = AWARDS.slice(1).map(function (a, idx) {
            var it = items[idx + 1] || null;
            var hasCover = !!(it && it.cover);
            var awardTxt = a.emoji + ' ' + a.label + (it && it.votes > 0 ? ' · ' + it.votes + ' 票' : '');
            return '<div class="vbr-row' + (hasCover ? '' : ' is-empty') + '">' +
                '<div class="vbr-thumb">' +
                    (hasCover ? '<img src="' + esc(it.cover) + '" alt="" loading="eager" decoding="async" referrerpolicy="no-referrer" />' : '') +
                '</div>' +
                '<div class="vbr-row-text">' +
                    '<div class="vbr-award">' + awardTxt + '</div>' +
                    '<div class="vbr-game">' + esc(it && it.title ? it.title : '待定') + '</div>' +
                '</div></div>';
        }).join('');

        gridEl.innerHTML = mainHtml + '<div class="vbr-list">' + rows + '</div>';

        // 封面加载失败 → 转占位（不换镜像，避免污染域名状态）
        gridEl.querySelectorAll('img').forEach(function (img) {
            img.addEventListener('error', function () {
                var row = img.closest('.vbr-row');
                if (row) row.classList.add('is-empty');
                var mainBox = img.closest('.vbr-main');
                if (mainBox) mainBox.classList.add('is-empty');
                img.remove();
            });
        });
    }

    function switchToResult() {
        if (!link) return;
        link.classList.add('is-result');
        link.setAttribute('aria-label', EVENT_YEAR + ' 女性主角游戏年度票选 · 查看全部结果');
        // 关掉宣传态拼贴图（省带宽）
        banner.querySelectorAll('.vote-banner-tile img').forEach(function (img) {
            img.removeAttribute('src');
        });
    }

    function readCache() {
        try {
            var raw = localStorage.getItem(CACHE_KEY);
            if (!raw) return null;
            var o = JSON.parse(raw);
            if (!o || !o.items || !o.items.length) return null;
            if (Date.now() - (o.ts || 0) > CACHE_TTL) return null;
            return o.items;
        } catch (e) { return null; }
    }

    function writeCache(items) {
        try {
            localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), items: items }));
        } catch (e) { /* 配额满就算了 */ }
    }

    /**
     * 拉取五赛道冠军。
     * 步骤：event → votes 全量分页聚合 → 每赛道 top1 → 查 games 拿标题封面
     * 任一环节失败（如 votes 表未建）返回 null，由调用方退回宣传态。
     */
    async function fetchChampions() {
        // 1. 活动
        var evRes = await restGet('vote_events',
            'select=id&year=eq.' + EVENT_YEAR + '&order=created_at.desc&limit=1');
        if (!evRes.ok) return null;
        var evRows = await evRes.json();
        if (!evRows || !evRows.length) return null;
        var eventId = evRows[0].id;

        // 2. votes 全量（PostgREST 单次上限 1000 行，用 Range 头分页）
        var counts = {};
        var offset = 0, PAGE = 1000;
        while (true) {
            var r = await restGet('votes',
                'select=award_type,game_id&event_id=eq.' + encodeURIComponent(eventId),
                { Range: offset + '-' + (offset + PAGE - 1) });
            if (!r.ok) return null;
            var rows = await r.json();
            if (!rows) return null;
            for (var i = 0; i < rows.length; i++) {
                var v = rows[i];
                if (!v.award_type || v.game_id == null) continue;
                if (!counts[v.award_type]) counts[v.award_type] = {};
                counts[v.award_type][v.game_id] = (counts[v.award_type][v.game_id] || 0) + 1;
            }
            if (rows.length < PAGE) break;
            offset += PAGE;
        }

        // 3. 每赛道得票最高者
        var winners = [];
        AWARDS.forEach(function (a) {
            var m = counts[a.key] || {};
            var bestId = null, bestN = 0;
            Object.keys(m).forEach(function (gid) {
                if (m[gid] > bestN) { bestN = m[gid]; bestId = gid; }
            });
            winners.push({ key: a.key, gameId: bestId, votes: bestN });
        });

        var ids = winners.filter(function (w) { return w.gameId != null; }).map(function (w) { return w.gameId; });
        if (!ids.length) return null;   // 一票都没有 → 不算有结果

        // 4. 取标题与封面
        var gRes = await restGet('games', 'select=id,title,cover&id=in.(' + ids.join(',') + ')');
        var gRows = gRes.ok ? await gRes.json() : [];
        var byId = {};
        (gRows || []).forEach(function (row) { byId[String(row.id)] = row; });

        return winners.map(function (w) {
            var row = w.gameId != null ? byId[String(w.gameId)] : null;
            return {
                key: w.key,
                title: row ? row.title : null,
                cover: row ? row.cover : null,
                votes: w.votes
            };
        });
    }

    /** 预览用：无真实票数时，用候选池里的 2026 游戏随机凑 5 款演示榜单 */
    async function fetchDemo() {
        var rows = await fetchPool();
        if (!rows.length) return null;
        var picked = shuffle(rows).slice(0, 5);
        return AWARDS.map(function (a, i) {
            var row = picked[i] || null;
            return {
                key: a.key,
                title: row ? row.title : null,
                cover: row ? row.cover : null,
                // 演示票数：由标题哈希生成，刷新不变，避免每次数字乱跳
                votes: row ? demoVotes(row.title || '') : 0
            };
        });
    }

    function demoVotes(title) {
        var h = 0;
        for (var i = 0; i < title.length; i++) { h = (h * 31 + title.charCodeAt(i)) % 100003; }
        return 60 + (h % 240);
    }

    async function initResult() {
        var preview = isPreview();
        if (!preview && !isEnded()) return;

        switchToResult();
        if (titleEl && preview) titleEl.textContent = EVENT_YEAR + ' 年度榜单 · 效果预览';

        // 缓存直出（预览不复用缓存，避免把演示数据当真实结果）
        if (!preview) {
            var cached = readCache();
            if (cached && cached.length) { renderResult(cached); return; }
        }
        renderSkeleton();

        var items = null;
        try { items = await fetchChampions(); } catch (e) { items = null; }

        if (items && items.length) {
            renderResult(items);
            if (!preview) writeCache(items);
            return;
        }

        // 拿不到真实结果
        if (preview) {
            var demo = null;
            try { demo = await fetchDemo(); } catch (e) { demo = null; }
            if (demo) { renderResult(demo); return; }
        }
        // 退回宣传态（宁可显示「查看最终榜单」入口，也不显示空榜单）
        link.classList.remove('is-result');
        applyPromoState();
        fillCoverTiles();
    }

    function init() {
        applyPromoState();
        if (!isEnded() && !isPreview()) {
            fillCoverTiles();
            return;
        }
        initResult();
    }

    // ---------- 启动 ----------
    // 本脚本以同步 <script> 紧跟在横幅标记之后执行（解析阶段，约 30ms）：
    // 这时 banner 已在 DOM 里，可以立刻上墙 → 4 张封面马上发请求，
    // 不用等 supabase-js（98KB）解析完，也不会排在画廊几百张图后面。
    // 若哪天被改回 defer / 放到 <head>，这里等 DOMContentLoaded 兜底，
    // 功能不受影响（只是晚一点点）。
    function start() {
        banner = document.getElementById('voteBanner');
        if (!banner) return false;
        link = document.getElementById('voteBannerLink');
        gridEl = document.getElementById('voteBannerGrid');
        titleEl = document.getElementById('voteBannerResultTitle');
        init();
        return true;
    }

    if (!start()) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () { start(); }, { once: true });
        } else {
            setTimeout(start, 0);
        }
    }
})();

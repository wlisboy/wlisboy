/* =============================================================================
 * WARP.yaml · 订阅控制台逻辑（原生 JS，无框架、无打包、零外部依赖）
 *
 * 约定
 *   - 所有请求都带 credentials: "same-origin"，鉴权靠 HttpOnly Cookie。
 *   - 任何接口返回 401 都视为会话失效：写日志后跳回登录页
 *     （页脚版本号用的公开接口 /version 不参与会话判定，见 loadVersion）。
 *   - 日志统一放 state.logs，界面最多保留 300 条。
 *   - 初始化 = 确认弹窗 → 流程弹窗 → 真实调用 /api/reg（wg → masque）。
 *   - 代码风格沿用 ES5 语法（无箭头函数 / 无模块语法），便于直接反代上线。
 * ========================================================================== */

(function () {
    "use strict";

    var LOG_MAX = 300;
    var THEME_KEY = "warp.theme";
    var LAST_INIT_KEY = "warp.lastInit";
    var SVG_NS = "http://www.w3.org/2000/svg";

    /* 初始化流程参数（与后端 /api/reg 的语义保持一致） */

    /* 流程两步：固定顺序，进度锚点为每步结束时的百分比 */
    var PHASES = ["wg", "masque"];
    var PHASE_PCT = { wg: 50, masque: 100 };
    var STEP_LABEL = {
        wg: "注册 WireGuard 凭证",
        masque: "注册 MASQUE 凭证"
    };

    var state = {
        status: null,        // /api/status 原样数据（wg / masque 为脱敏摘要）
        stats: null,         // /api/stats 公开统计（节点规模）；null = 保留页面内置默认值
        subUrl: "",          // /api/subtoken 返回的真实订阅链接
        // 只缓存公钥/私钥两个字段，/api/keys 返回的 token、deviceId 一律不进内存
        keys: { wg: null, masque: null },
        logs: [],
        running: false,      // 初始化流程是否运行中
        activeStep: null,    // 当前步骤 id（wg / masque）
        redirected: false,   // 已触发过会话失效跳转，避免重复跳转
        // 链式管理（/version 构建号达标后才启用，见 enableChainPanel）
        chain: {
            enabled: false,
            version: "",
            build: 0,
            nodes: [],
            statuses: {},
            inflight: {},      // 各节点进行中的测试 Promise：同一节点重复触发时复用，避免并发 /api/check 与结果互相覆盖
            itemEls: {},
            testingAll: false,
            autoTested: false,  // 本次页面生命周期是否已执行过「首次加载自动测试」（后续增删触发的加载不再自动测）
            reordering: false,  // 拖拽排序的 PATCH 进行中（期间禁止再次拖拽）
            removed: [],        // 已删除待撤回的节点：[{node, index, status, restoring}]，仅存当前页面内存（刷新即消失）
            confirmDeleteId: "",   // 已进入「确定」二次确认态的节点 id
            confirmDeleteTimer: 0, // 二次确认自动复位定时器
            modalOpen: false,
            mode: "custom",
            checkPassed: false,
            verifying: false,
            verifyToken: 0,
            checkToken: "",      // 最近一次 /api/check 成功后服务端签发的验证凭据（免重复验证），表单变化即作废
            submitting: false,
            cmToken: 0,
            cmLoading: false,
            cmLoadFailed: false, // 无可选地区（三源全失败或全部条目不可解析）：显示状态文案而非「请先选地区」引导
            cmEntries: [],
            cmEls: [],
            cmEmptyEl: null,
            cmAdding: {},
            cmOnlyUsable: false,
            cmRegions: [],
            cmRegion: ""
        }
    };

    /* ------------------------------ DOM 引用 ------------------------------ */

    function $(id) {
        return document.getElementById(id);
    }

    var el = {
        globalStatus: $("global-status"),
        globalStatusText: $("global-status-text"),
        btnRefresh: $("btn-refresh"),
        btnLogout: $("btn-logout"),

        statCredsCard: $("stat-creds-card"),
        statCredsValue: $("stat-creds-value"),
        statCredsUnit: $("stat-creds-unit"),
        statWg: $("stat-wg"),
        statMasque: $("stat-masque"),

        statSubCard: $("stat-sub-card"),
        statSubValue: $("stat-sub-value"),
        statSubText: $("stat-sub-text"),
        statSubMask: $("stat-sub-mask"),

        statInitCard: $("stat-init-card"),
        statInitValueWrap: $("stat-init-value-wrap"),
        statInitValue: $("stat-init-value"),
        statInitUnit: $("stat-init-unit"),
        statInitTime: $("stat-init-time"),

        statNodeTotal: $("stat-node-total"),
        statNodeAwg: $("stat-node-awg"),
        statNodeH2: $("stat-node-h2"),
        statNodeH3: $("stat-node-h3"),
        credWgNodes: $("cred-wg-nodes"),
        credMasqueNodes: $("cred-masque-nodes"),

        subBadge: $("sub-badge"),
        subBadgeText: $("sub-badge-text"),
        subUrl: $("sub-url"),
        btnCopySub: $("btn-copy-sub"),
        btnImportClash: $("btn-import-clash"),
        btnImportShadowrocket: $("btn-import-shadowrocket"),
        btnResetSub: $("btn-reset-sub"),
        qrFrame: $("qr-frame"),
        subQrBox: $("sub-qr-box"),
        qrCaptionText: $("qr-caption-text"),

        credBadge: $("cred-badge"),
        credBadgeText: $("cred-badge-text"),
        credActionNote: $("cred-action-note"),
        btnInit: $("btn-init"),
        btnInitIcon: $("btn-init-icon"),
        btnInitSpinner: $("btn-init-spinner"),
        btnInitText: $("btn-init-text"),

        logList: $("log-list"),
        logCount: $("log-count"),
        btnCopyLogs: $("btn-copy-logs"),
        btnClearLogs: $("btn-clear-logs"),

        footVersion: $("foot-version"),
        footVersionText: $("foot-version-text"),

        modalBackdrop: $("modal-backdrop"),
        modal: $("modal"),
        modalClose: $("modal-close"),
        modalIcon: $("modal-icon"),
        modalIconUse: $("modal-icon-use"),
        modalKicker: $("modal-kicker"),
        modalTitle: $("modal-title"),
        modalDesc: $("modal-desc"),
        modalImpact: $("modal-impact"),
        modalImpactTitle: $("modal-impact-title"),
        modalImpactList: $("modal-impact-list"),
        modalConsent: $("modal-consent"),
        modalConsentCheck: $("modal-consent-check"),
        modalCancel: $("modal-cancel"),
        modalConfirm: $("modal-confirm"),

        wfBackdrop: $("wf-backdrop"),
        wfModal: $("wf-modal"),
        wfTitle: $("wf-title"),
        wfDesc: $("wf-desc"),
        wfBadge: $("wf-badge"),
        wfBadgeText: $("wf-badge-text"),
        wfClose: $("wf-close"),
        wfSummary: $("wf-summary"),
        wfSummaryTitle: $("wf-summary-title"),
        wfPercent: $("wf-percent"),
        wfProgress: $("wf-progress"),
        wfProgressFill: $("wf-progress-fill"),
        wfStepCount: $("wf-step-count"),
        wfEstimate: $("wf-estimate"),
        wfSteps: $("wf-steps"),
        wfFootNote: $("wf-foot-note"),
        wfDone: $("wf-done"),
        wfDoneIcon: $("wf-done-icon"),
        wfDoneSpinner: $("wf-done-spinner"),
        wfDoneText: $("wf-done-text"),

        toastRegion: $("toast-region")
    };

    /* 两步流程步骤节点（按 data-step 索引） */
    var stepEls = {};
    (function () {
        var nodes = el.wfSteps ? el.wfSteps.querySelectorAll(".wf-step") : [];
        for (var i = 0; i < nodes.length; i++) {
            stepEls[nodes[i].getAttribute("data-step")] = nodes[i];
        }
    })();

    /* ------------------------------ 小工具 ------------------------------ */

    function pad2(n) {
        return n < 10 ? "0" + n : String(n);
    }

    function setClass(node, className) {
        if (node) node.className = className;
    }

    function fmtClock(ts) {
        var d = new Date(ts);
        return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
    }

    function fmtDateTime(ts) {
        var n = Number(ts);
        if (!n) return "—";
        var d = new Date(n);
        return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate())
            + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    }

    function fmtHHMM(ts) {
        var d = new Date(Number(ts));
        return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    }

    function fmtDate(ts) {
        var d = new Date(Number(ts));
        return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    }

    function fmtShort(ts) {
        var d = new Date(Number(ts));
        return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate())
            + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    }

    /** 订阅链接里的 token 末 4 位（仅用于界面显示，链接本身不进日志）。 */
    function tokenTail(url) {
        var idx = String(url || "").indexOf("token=");
        if (idx < 0) return "····";
        var token = String(url).slice(idx + 6);
        return token ? token.slice(-4) : "····";
    }

    /**
     * 复制文本：优先 clipboard API，失败回退 select + execCommand。
     * @param {string} textValue
     * @returns {Promise<boolean>}
     */
    async function copyText(textValue) {
        if (!textValue) return false;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(textValue);
                return true;
            }
        } catch (e) {
            /* 落到下面的回退分支 */
        }
        try {
            var ta = document.createElement("textarea");
            ta.value = textValue;
            ta.setAttribute("readonly", "readonly");
            ta.style.position = "fixed";
            ta.style.top = "-1000px";
            ta.style.left = "-1000px";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            ta.setSelectionRange(0, textValue.length);
            var ok = document.execCommand("copy");
            document.body.removeChild(ta);
            return !!ok;
        } catch (e) {
            return false;
        }
    }

    /** 复制成功后按钮短暂变为「已复制」。 */
    function flashCopied(btn) {
        if (!btn) return;
        var use = btn.querySelector("svg use");
        var span = btn.querySelector("span");
        var oldHref = use ? use.getAttribute("href") : null;
        var oldText = span ? span.textContent : null;
        btn.classList.add("is-copied");
        if (use) use.setAttribute("href", "#i-check");
        if (span) span.textContent = "已复制";
        window.setTimeout(function () {
            btn.classList.remove("is-copied");
            if (use && oldHref) use.setAttribute("href", oldHref);
            if (span && oldText !== null) span.textContent = oldText;
        }, 1300);
    }

    /* ------------------------------ Toast ------------------------------ */

    var TOAST_ICON = { ok: "i-check-circle", err: "i-alert-circle", info: "i-info" };

    /**
     * 右下角轻提示（最多同时 3 条，默认 3.2 秒后自动消失）。
     * options.actionText + options.onAction 可挂一个操作按钮（如排序 / 删除后的「撤销」）。
     * @param {string} message 文案
     * @param {"ok"|"err"|"info"} [type]
     * @param {{actionText?: string, onAction?: Function, duration?: number}} [options]
     */
    function toast(message, type, options) {
        var kind = type === "err" || type === "info" ? type : "ok";
        var opts = options && typeof options === "object" ? options : {};
        if (!el.toastRegion) return;

        var node = document.createElement("div");
        node.className = "toast is-" + kind;
        node.setAttribute("role", kind === "err" ? "alert" : "status");

        var svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("class", "icon");
        svg.setAttribute("aria-hidden", "true");
        var use = document.createElementNS(SVG_NS, "use");
        use.setAttribute("href", "#" + TOAST_ICON[kind]);
        svg.appendChild(use);

        var text = document.createElement("span");
        text.textContent = String(message == null ? "" : message);

        node.appendChild(svg);
        node.appendChild(text);

        var timer = 0;
        var actionFn = typeof opts.onAction === "function" ? opts.onAction : null;
        if (opts.actionText && actionFn) {
            var actionBtn = document.createElement("button");
            actionBtn.type = "button";
            actionBtn.className = "toast-action";
            actionBtn.appendChild(chainIcon("i-undo"));
            var actionLabel = document.createElement("span");
            actionLabel.textContent = String(opts.actionText);
            actionBtn.appendChild(actionLabel);
            actionBtn.addEventListener("click", function (ev) {
                if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
                window.clearTimeout(timer);
                if (node.parentNode) node.parentNode.removeChild(node);
                actionFn();
            });
            node.appendChild(actionBtn);
        }

        el.toastRegion.appendChild(node);

        while (el.toastRegion.children.length > 3) {
            el.toastRegion.removeChild(el.toastRegion.firstChild);
        }

        var duration = Number(opts.duration) > 0 ? Number(opts.duration) : 3200;
        timer = window.setTimeout(function () {
            node.classList.add("is-leaving");
            window.setTimeout(function () {
                if (node.parentNode) node.parentNode.removeChild(node);
            }, 200);
        }, duration);
        node.addEventListener("click", function () {
            window.clearTimeout(timer);
            if (node.parentNode) node.parentNode.removeChild(node);
        });
    }

    /* ------------------------------ 日志 ------------------------------ */

    function logTag(level) {
        return level === "ok" ? "OK" : (level === "err" ? "ERR" : "INFO");
    }

    function buildLogRow(item) {
        var row = document.createElement("div");
        row.className = "log-row" + (item.level === "err" ? " is-err" : "");

        var time = document.createElement("span");
        time.className = "log-time";
        time.textContent = fmtClock(item.ts);

        var tag = document.createElement("span");
        tag.className = "log-tag is-" + item.level;
        tag.textContent = logTag(item.level);

        var msg = document.createElement("span");
        msg.className = "log-msg";
        msg.textContent = item.msg;

        row.appendChild(time);
        row.appendChild(tag);
        row.appendChild(msg);
        return row;
    }

    /**
     * 追加一行日志（保留最近 LOG_MAX 条）。
     * @param {string} msg 内容
     * @param {"info"|"ok"|"err"} [level] 级别（仅影响颜色）
     */
    function log(msg, level) {
        var item = {
            msg: String(msg == null ? "" : msg),
            level: level === "ok" || level === "err" ? level : "info",
            ts: Date.now()
        };
        state.logs.push(item);
        if (state.logs.length > LOG_MAX) state.logs.shift();

        if (el.logList) {
            el.logList.appendChild(buildLogRow(item));
            while (el.logList.children.length > LOG_MAX) {
                el.logList.removeChild(el.logList.firstChild);
            }
            el.logList.scrollTop = el.logList.scrollHeight;
        }
        if (el.logCount) el.logCount.textContent = state.logs.length + " 条";
    }

    function copyLogs() {
        if (!state.logs.length) {
            toast("暂无可复制的日志", "info");
            return;
        }
        var lines = [];
        for (var i = 0; i < state.logs.length; i++) {
            var item = state.logs[i];
            lines.push("[" + fmtClock(item.ts) + "] [" + logTag(item.level) + "] " + item.msg);
        }
        copyText(lines.join("\n")).then(function (ok) {
            if (ok) {
                toast("日志已复制", "ok");
                flashCopied(el.btnCopyLogs);
            } else {
                toast("复制失败，请手动选择日志复制", "err");
            }
        });
    }

    function clearLogs() {
        state.logs = [];
        if (el.logList) el.logList.textContent = "";
        if (el.logCount) el.logCount.textContent = "0 条";
        log("日志已清空", "info");
        toast("日志已清空", "info");
    }

    /* ------------------------------ 主题 ------------------------------ */

    function initTheme() {
        var root = document.documentElement;
        var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

        function isTheme(v) {
            return v === "light" || v === "dark";
        }

        function readStored() {
            try {
                var v = window.localStorage.getItem(THEME_KEY);
                return isTheme(v) ? v : null;
            } catch (e) {
                return null;
            }
        }

        function writeStored(theme) {
            try {
                window.localStorage.setItem(THEME_KEY, theme);
            } catch (e) {
                /* 隐私模式 / 缓存被禁用时仅本次会话生效 */
            }
        }

        function syncControls(theme) {
            var next = theme === "dark" ? "light" : "dark";
            var nextLabel = next === "dark" ? "夜间模式" : "日间模式";
            var buttons = document.querySelectorAll("[data-theme-toggle]");
            for (var i = 0; i < buttons.length; i++) {
                var btn = buttons[i];
                btn.setAttribute("aria-label", "切换到" + nextLabel);
                btn.setAttribute("title", "切换到" + nextLabel);
                var label = btn.querySelector("[data-theme-label]");
                if (label) label.textContent = nextLabel;
            }
        }

        function applyTheme(theme, persist) {
            if (!isTheme(theme)) return;
            root.setAttribute("data-theme", theme);
            root.style.colorScheme = theme;
            if (persist) writeStored(theme);
            syncControls(theme);
        }

        function toggleTheme() {
            var current = root.getAttribute("data-theme") === "dark" ? "dark" : "light";
            applyTheme(current === "dark" ? "light" : "dark", true);
        }

        // 首次加载：缓存优先，没有缓存则跟随系统并立即写入缓存
        var initial = readStored();
        if (!initial) {
            initial = media && media.matches ? "dark" : "light";
            writeStored(initial);
        }
        applyTheme(initial, false);

        var buttons = document.querySelectorAll("[data-theme-toggle]");
        for (var i = 0; i < buttons.length; i++) {
            buttons[i].addEventListener("click", toggleTheme);
        }

        // 同源多标签页同步
        window.addEventListener("storage", function (event) {
            if (event.key !== THEME_KEY) return;
            if (isTheme(event.newValue)) applyTheme(event.newValue, false);
        });

        // 只有在没有显式记录时才跟随系统切换
        if (media) {
            var onChange = function (event) {
                if (readStored()) return;
                applyTheme(event.matches ? "dark" : "light", false);
            };
            if (media.addEventListener) media.addEventListener("change", onChange);
            else if (media.addListener) media.addListener(onChange);
        }
    }

    /* ------------------------------ 网络层 ------------------------------ */

    function sessionExpired() {
        if (state.redirected) return;
        state.redirected = true;
        log("会话已失效，请重新登录", "err");
        window.setTimeout(function () {
            location.replace("/");
        }, 900);
    }

    function errOf(r) {
        if (r && r.body && r.body.error) return r.body.error;
        return "HTTP " + (r ? r.status : "?");
    }

    /**
     * 统一请求封装（/api/* 业务接口的唯一 fetch 调用点；页脚用的公开 /version
     * 由 loadVersion 单独发请求，不走这里，避免 401 误判成会话失效）。
     * @param {string} path 接口路径（必须以 /api/ 开头）
     * @param {{method?: string, body?: object}} [options]
     * @returns {Promise<{status: number, ok: boolean, body: any}>}
     */
    async function api(path, options) {
        var opts = options || {};
        var init = {
            method: opts.method || "GET",
            credentials: "same-origin",
            headers: {}
        };
        if (opts.body !== undefined) {
            init.headers["content-type"] = "application/json";
            init.body = JSON.stringify(opts.body);
        }

        var res;
        try {
            res = await fetch(path, init);
        } catch (e) {
            throw new Error("网络请求失败：" + (e && e.message ? e.message : e));
        }

        var body = null;
        try {
            body = await res.json();
        } catch (e) {
            body = null;
        }

        if (res.status === 401) sessionExpired();

        return { status: res.status, ok: res.status >= 200 && res.status < 300, body: body };
    }

    /** 两段凭证是否都已就绪（以 /api/status 的脱敏摘要为准）。 */
    function allReady() {
        return !!(state.status && state.status.wg && state.status.masque);
    }

    function credCount() {
        var s = state.status || {};
        return (s.wg ? 1 : 0) + (s.masque ? 1 : 0);
    }

    /**
     * 从 /api/keys 的单段记录里只摘出公钥/私钥。
     * token、deviceId 等字段一律丢弃：token 属于订阅凭据，不该留在页面内存里。
     * @param {any} rec 接口返回的原始记录
     * @returns {{privateKey: string, publicKey: string}|null}
     */
    function pickKeyPair(rec) {
        if (!rec) return null;
        return {
            privateKey: typeof rec.privateKey === "string" ? rec.privateKey : "",
            publicKey: typeof rec.publicKey === "string" ? rec.publicKey : ""
        };
    }

    /**
     * 读取完整凭证里的公钥/私钥并刷新渲染。
     * 失败只降级为「无密钥」并写日志，不打断状态刷新流程。
     * @returns {Promise<void>}
     */
    async function loadKeys() {
        var r = null;
        try {
            r = await api("/api/keys");
        } catch (e) {
            log("读取凭证密钥失败：" + (e && e.message ? e.message : e), "err");
            state.keys = { wg: null, masque: null };
            return;
        }

        if (!r.ok) {
            log("读取凭证密钥失败：" + errOf(r), "err");
            state.keys = { wg: null, masque: null };
            return;
        }

        var body = r.body || {};
        state.keys = {
            wg: pickKeyPair(body.wg),
            masque: pickKeyPair(body.masque)
        };
    }

    /**
     * 读取 /api/status 并刷新界面；每次刷新都重新取密钥（注册完成后私钥会变）。
     * @param {boolean} [quiet] 静默刷新（不写「状态已刷新」日志）
     * @returns {Promise<any|null>} 状态对象；失败返回 null
     */
    async function loadStatus(quiet) {
        var r = await api("/api/status");
        if (!r.ok) {
            log("读取状态失败：" + errOf(r), "err");
            return null;
        }
        state.status = r.body || {};

        // 先清空并按「无密钥」降级渲染，避免刷新瞬间还展示上一轮的旧密钥
        state.keys = { wg: null, masque: null };
        renderData();

        await loadKeys();
        renderData();

        if (!quiet) {
            log("状态已刷新：initialized=" + (state.status.initialized ? "true" : "false")
                + "，rawBase=" + (state.status.rawBase || "-"), "info");
        }
        return state.status;
    }

    /** 读取真实订阅链接并刷新界面与二维码。 */
    async function loadSubToken() {
        var r = await api("/api/subtoken");
        if (!r.ok) {
            log("读取订阅链接失败：" + errOf(r), "err");
            return false;
        }
        state.subUrl = (r.body && r.body.subUrl) || "";
        renderData();
        renderQr();
        return true;
    }

    /**
     * 校验公开统计接口的响应体，产出只含四个节点数字段的对象。
     * 必须 ok === true，且四个字段都是非负有限数字，否则一律视为无效（返回 null）。
     * @param {any} body 接口响应体
     * @returns {{AmneziaWG: number, MASQUE_H2: number, MASQUE_H3: number, total: number}|null}
     */
    function pickStats(body) {
        if (!body || body.ok !== true) return null;
        var keys = ["AmneziaWG", "MASQUE_H2", "MASQUE_H3", "total"];
        var out = {};
        for (var i = 0; i < keys.length; i++) {
            var value = body[keys[i]];
            if (typeof value !== "number" || !isFinite(value) || value < 0) return null;
            out[keys[i]] = value;
        }
        return out;
    }

    /**
     * 读取公开统计接口（GET /api/stats，免鉴权、不读 KV）刷新节点规模数字。
     * 该接口不会 401，因此不涉及会话跳转；失败 / 字段非法时静默保留当前 state.stats
     * （首屏为 null 时页面保留内置静态默认值），不写日志、不阻断面板其它刷新。
     * @returns {Promise<void>}
     */
    async function loadStats() {
        var r = null;
        try {
            r = await api("/api/stats");
        } catch (e) {
            return;
        }
        if (!r || !r.ok) return;
        var stats = pickStats(r.body);
        if (!stats) return;
        state.stats = stats;
        renderData();
    }

    /** 状态 → 密钥 → 订阅链接 的整轮刷新。 */
    async function refreshAll(quiet) {
        await loadStatus(quiet);
        await loadSubToken();
        await loadStats();
        renderData();
    }

    /* ------------------------------ 页脚版本号 ------------------------------ */

    /* 兜底版本号：/version 拿不到合法版本号时统一显示它。
       与 index.html 页脚里的静态初始文本保持一致，JS 未执行 / 请求未回来时用户看到的就是它。 */
    var DEFAULT_VERSION = "v1.0.0";

    /**
     * 把三段式版本串（形如 "1.0.20261227160310"）压缩成可展示的短版本号：
     * 前两段原样保留，第三段（时间戳）只取前 8 位数字，前面加 v。
     * 例："1.0.20261227160310" -> "v1.0.20261227"（与 admin/login.html 的规则一致）。
     * @param {*} raw 接口返回的 Version 值（期望是字符串）
     * @returns {string} 合法时返回形如 "v1.0.20261227" 的文本；类型不对 / 格式不符 / 时间戳不足 8 位时返回空串
     */
    function shortVersion(raw) {
        if (typeof raw !== "string") return "";
        var parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(raw);
        if (!parts) return "";
        var build = parts[3];
        if (build.length < 8) return "";
        return "v" + parts[1] + "." + parts[2] + "." + build.slice(0, 8);
    }

    /**
     * 写入页脚版本号文本节点：只写版本号本身（textContent），空值回落到兜底版本号。
     * @param {string} text 已校验的展示文本（短版本号或兜底值）
     */
    function showVersion(text) {
        var node = el.footVersionText || el.footVersion;
        if (!node) return;
        node.textContent = text || DEFAULT_VERSION;
    }

    /**
     * 读取公开版本接口（GET /version）刷新页脚版本号。
     * /version 是免鉴权的公开接口，401 也不该把页面判成会话失效，所以不走 api()，
     * 直接独立 fetch（全文件第 2 处 fetch 调用点，同样带 credentials + cache: no-store）。
     * 全链兜底：非 2xx / res.ok 为假 / json 解析失败 / body 为空 / Version 缺失、null、
     * 非字符串、格式非法 / 时间戳不足 8 位 / 网络拒绝 / fetch 同步抛错或返回非 Promise
     * → 一律静默保持兜底版本号 v1.0.0，不写日志、不弹错、不触发会话失效、不阻断面板其它加载。
     */
    function loadVersion() {
        /* 先复位为兜底版本号：避免重试 / 换数据源时残留上一次的旧值。 */
        showVersion(DEFAULT_VERSION);
        /* 整条链包 try：window.fetch 同步抛错也不能从 boot() 冒出未捕获异常。 */
        try {
            fetch("/version", {
                method: "GET",
                credentials: "same-origin",
                cache: "no-store"
            }).then(function (res) {
                if (!res || !res.ok) return null;
                return res.json().catch(function () { return null; });
            }).then(function (body) {
                var versionText = body && typeof body.Version === "string" ? body.Version : "";
                showVersion(body ? shortVersion(body.Version) : "");
                state.chain.version = versionText;
                state.chain.build = chainBuildNumber(versionText);
                // 版本门控：只有后端构建号达标才展示并初始化链式管理；
                // /version 失败 / 格式非法 / 最后一段非数字时保持隐藏，且不发起任何链式请求。
                if (state.chain.build >= CHAIN_MIN_BUILD) enableChainPanel();
            }).catch(function () {
                /* 网络异常 / 链上抛错：回落到兜底版本号 */
                showVersion(DEFAULT_VERSION);
            });
        } catch (e) {
            /* 同步抛错 / 返回非 Promise：回落到兜底版本号，不影响面板其它加载 */
            showVersion(DEFAULT_VERSION);
        }
    }

    /* ------------------------------ 数据渲染 ------------------------------ */

    /** 「最近初始化」这一张卡：运行中 / 本地记录的真实耗时 / 凭证时间戳 / 未初始化。 */
    function readLastInit() {
        try {
            var raw = window.localStorage.getItem(LAST_INIT_KEY);
            if (!raw) return null;
            var data = JSON.parse(raw);
            if (!data || typeof data !== "object") return null;
            var ms = Number(data.ms);
            var at = Number(data.at);
            if (!isFinite(ms) || ms <= 0 || !isFinite(at) || at <= 0) return null;
            return { ms: ms, at: at };
        } catch (e) {
            return null;
        }
    }

    /** 浏览器里成功跑完一次初始化后，把真实耗时落盘（无记录时界面回落到凭证时间戳）。 */
    function saveLastInit(ms) {
        if (!isFinite(ms) || ms <= 0) return;
        try {
            window.localStorage.setItem(LAST_INIT_KEY, JSON.stringify({ ms: Math.round(ms), at: Date.now() }));
        } catch (e) {
            /* 缓存不可写：本次仅在流程弹窗里展示耗时 */
        }
    }

    function stepSummary(step) {
        var idx = PHASES.indexOf(step);
        if (idx < 0) return "准备初始化流程…";
        return "第 " + (idx + 1) + " / 2 步 · " + STEP_LABEL[step];
    }

    /** 渲染某段凭证卡：设备 ID / 注册时间 / 公钥 / 私钥（明文展示）与按钮可用性。 */
    function renderCred(stage) {
        var card = document.querySelector('.cred[data-cred="' + stage + '"]');
        if (!card) return;

        var summary = state.status ? state.status[stage] : null;
        var has = !!summary;
        var item = state.keys ? state.keys[stage] : null;
        var pubKey = item ? item.publicKey : "";
        var privKey = item ? item.privateKey : "";

        card.classList.toggle("is-empty", !has);

        var chip = card.querySelector("[data-cred-state]");
        var chipText = card.querySelector("[data-cred-state-text]");
        if (chip) setClass(chip, "chip " + (has ? "is-ok" : "is-warn"));
        if (chipText) chipText.textContent = has ? "已就绪" : "未注册";

        var devNode = card.querySelector('[data-field="device"]');
        if (devNode) {
            devNode.textContent = has ? (summary.deviceId || "—") : "未注册";
            devNode.classList.toggle("is-muted", !has);
        }

        var tsNode = card.querySelector('[data-field="ts"]');
        if (tsNode) {
            tsNode.textContent = has ? fmtDateTime(summary.ts) : "—";
            tsNode.classList.toggle("is-muted", !has);
        }

        var pubNode = card.querySelector('[data-field="pub"]');
        if (pubNode) {
            pubNode.textContent = has ? (pubKey || "—") : "未注册";
            pubNode.classList.toggle("is-empty", !has || !pubKey);
            /* 单行省略号展示，完整值挂在 title 悬停可见；无密钥时清空避免无意义提示 */
            if (has && pubKey) pubNode.title = pubKey;
            else pubNode.removeAttribute("title");
        }

        var privNode = card.querySelector('[data-field="priv"]');
        if (privNode) {
            privNode.textContent = has ? (privKey || "—") : "未注册";
            privNode.classList.toggle("is-empty", !has || !privKey);
            /* 与公钥同构：单行省略号展示，完整明文挂在 title 悬停可见；无密钥时清空避免无意义提示 */
            if (has && privKey) privNode.title = privKey;
            else privNode.removeAttribute("title");
        }

        var pubBtn = card.querySelector('[data-action="copy-pub"]');
        if (pubBtn) {
            pubBtn.hidden = !has;
            pubBtn.disabled = !(has && pubKey);
        }
        var privCopyBtn = card.querySelector('[data-action="copy-priv"]');
        if (privCopyBtn) {
            privCopyBtn.hidden = !has;
            privCopyBtn.disabled = !(has && privKey);
        }
    }

    /** 全量渲染：状态胶囊 → 四张概览卡 → 凭证面板 → 订阅面板 → 初始化入口。 */
    function renderData() {
        var wg = state.status ? state.status.wg : null;
        var masque = state.status ? state.status.masque : null;
        var loaded = !!state.status;
        var count = (wg ? 1 : 0) + (masque ? 1 : 0);
        var ready = !!(wg && masque);
        var subReady = ready && !!state.subUrl;

        /* 页头标题旁的状态胶囊 */
        if (state.running) {
            setClass(el.globalStatus, "status-pill is-accent");
            el.globalStatusText.textContent = "初始化流程运行中";
        } else if (!loaded) {
            setClass(el.globalStatus, "status-pill");
            el.globalStatusText.textContent = "正在读取状态…";
        } else if (count === 0) {
            setClass(el.globalStatus, "status-pill is-warn");
            el.globalStatusText.textContent = "等待初始化";
        } else if (!ready) {
            setClass(el.globalStatus, "status-pill is-warn");
            el.globalStatusText.textContent = "凭证待补齐";
        } else {
            setClass(el.globalStatus, "status-pill is-ok");
            el.globalStatusText.textContent = "服务运行正常";
        }

        /* 概览 1：凭证状态 */
        if (!loaded && !state.running) {
            setClass(el.statCredsCard, "stat");
            el.statCredsValue.textContent = "— / 2";
            el.statCredsUnit.textContent = "读取中";
            setClass(el.statWg, "mini-state is-off");
            setClass(el.statMasque, "mini-state is-off");
        } else {
            setClass(el.statCredsCard, "stat" + (count === 2 ? " is-ok" : (state.running ? " is-accent" : " is-warn")));
            el.statCredsValue.textContent = count + " / 2";
            el.statCredsUnit.textContent = count === 2
                ? "已就绪"
                : (count === 1 ? "待补齐" : (state.running ? "注册中" : "未注册"));
            setClass(el.statWg, "mini-state" + (wg ? "" : " is-off"));
            setClass(el.statMasque, "mini-state" + (masque ? "" : " is-off"));
        }

        /* 概览 2：订阅链接（链接本身有效 ⇔ 两类凭证齐全且已拿到 subUrl） */
        if (subReady) {
            setClass(el.statSubCard, "stat is-ok");
            el.statSubValue.textContent = "有效";
            el.statSubText.textContent = "1 条生效中";
            el.statSubMask.textContent = "token ····" + tokenTail(state.subUrl);
        } else if (!loaded && !state.subUrl) {
            setClass(el.statSubCard, "stat");
            el.statSubValue.textContent = "读取中";
            el.statSubText.textContent = "正在读取订阅链接";
            el.statSubMask.textContent = "token ····";
        } else {
            setClass(el.statSubCard, "stat is-warn");
            el.statSubValue.textContent = "未就绪";
            el.statSubText.textContent = state.subUrl ? "凭证补齐后可拉取" : "初始化后生成";
            el.statSubMask.textContent = state.subUrl ? "token ····" + tokenTail(state.subUrl) : "token ····";
        }

        /* 概览 3：节点规模（/api/stats 的实时数字；未取到时保留 HTML 内置静态默认值） */
        if (state.stats) {
            if (el.statNodeTotal) el.statNodeTotal.textContent = String(state.stats.total);
            if (el.statNodeAwg) el.statNodeAwg.textContent = "AWG " + state.stats.AmneziaWG;
            if (el.statNodeH2) el.statNodeH2.textContent = "H2 " + state.stats.MASQUE_H2;
            if (el.statNodeH3) el.statNodeH3.textContent = "H3 " + state.stats.MASQUE_H3;
        }

        /* 概览 4：最近初始化（不写死任何耗时，只用真实数据） */
        var lastInit = readLastInit();
        var showDuration = !state.running && !!lastInit;
        if (el.statInitValueWrap) el.statInitValueWrap.classList.toggle("is-text", !showDuration);

        if (state.running) {
            setClass(el.statInitCard, "stat is-accent");
            el.statInitValue.textContent = "进行中";
            el.statInitUnit.textContent = "";
            el.statInitTime.textContent = stepSummary(state.activeStep);
        } else if (lastInit) {
            setClass(el.statInitCard, "stat");
            el.statInitValue.textContent = (lastInit.ms / 1000).toFixed(1);
            el.statInitUnit.textContent = "秒";
            el.statInitTime.textContent = fmtShort(lastInit.at) + " 完成";
        } else {
            var ts = Math.max(Number(wg && wg.ts) || 0, Number(masque && masque.ts) || 0);
            if (ts > 0) {
                // 没有本机记录时，用凭证自身的注册时间（取较新的一段）诚实回落
                setClass(el.statInitCard, "stat");
                el.statInitValue.textContent = fmtHHMM(ts);
                el.statInitUnit.textContent = "";
                el.statInitTime.textContent = fmtDate(ts) + " 注册";
            } else {
                setClass(el.statInitCard, "stat is-warn");
                el.statInitValue.textContent = "—";
                el.statInitUnit.textContent = "尚未初始化";
                el.statInitTime.textContent = "点击初始化开始";
            }
        }

        /* WARP 凭证面板 */
        if (!loaded && !state.running) {
            setClass(el.credBadge, "chip is-muted");
            el.credBadgeText.textContent = "读取中";
        } else {
            setClass(el.credBadge, "chip " + (count === 2 ? "is-ok" : (count === 1 || state.running ? "is-accent" : "is-warn")));
            el.credBadgeText.textContent = count + " / 2 " + (count === 2 ? "就绪" : (count === 1 ? "部分就绪" : "待注册"));
        }
        renderCred("wg");
        renderCred("masque");

        /* 凭证卡副标题的节点数来自同一份公开统计（未取到时保留 HTML 内置静态默认值） */
        if (state.stats) {
            if (el.credWgNodes) {
                el.credWgNodes.textContent = "AmneziaWG · " + state.stats.AmneziaWG + " 个节点";
            }
            if (el.credMasqueNodes) {
                el.credMasqueNodes.textContent = "MASQUE H2 / H3 · "
                    + (state.stats.MASQUE_H2 + state.stats.MASQUE_H3) + " 个节点";
            }
        }

        /* 订阅分发面板 */
        if (subReady) {
            setClass(el.subBadge, "chip is-ok");
            el.subBadgeText.textContent = "有效";
        } else if (!loaded && !state.subUrl) {
            setClass(el.subBadge, "chip is-muted");
            el.subBadgeText.textContent = "读取中";
        } else {
            setClass(el.subBadge, "chip is-warn");
            el.subBadgeText.textContent = "未就绪";
        }
        // 只有「凭证齐全 + 已拿到 subUrl」才展示 / 允许复制这条链接：
        // 否则 /api/subtoken 虽已生成 token，但 /sub 必然 404，展示出来自相矛盾。
        if (el.subUrl && document.activeElement !== el.subUrl) {
            el.subUrl.value = subReady ? state.subUrl : "";
        }
        el.subUrl.placeholder = "完成初始化后生成订阅链接";
        el.btnCopySub.disabled = !subReady;
        el.btnImportClash.disabled = !subReady;
        el.btnImportShadowrocket.disabled = !subReady;
        el.btnResetSub.disabled = state.running || !subReady;

        /* 初始化入口（位于 WARP 凭证面板底部） */
        if (state.running) {
            el.credActionNote.textContent = "初始化流程运行中，请在弹出的窗口中查看进度。";
        } else if (!loaded) {
            el.credActionNote.textContent = "正在读取实例状态…";
        } else if (ready) {
            el.credActionNote.textContent = "需要刷新凭证时再执行初始化，流程会重新注册并覆盖当前凭证。";
        } else {
            el.credActionNote.textContent = "尚未初始化：完成流程后会生成两类凭证与订阅链接。";
        }

        el.btnInit.disabled = state.running || !loaded;
        el.btnInitIcon.hidden = state.running;
        el.btnInitSpinner.hidden = !state.running;
        el.btnInitText.textContent = state.running ? "初始化中…" : (ready ? "重新初始化" : "初始化注册");
        el.btnInit.setAttribute("aria-busy", state.running ? "true" : "false");
    }

    /* ------------------------------ 二维码 ------------------------------ */

    var lastQrUrl = "";

    /**
     * 生成并展示订阅链接二维码（凭证齐全 + 链接就绪时才出图，否则显示空状态占位）。
     * 链接只交给 WarpQR 编码，不拼进任何 HTML 属性。
     * @param {boolean} [force] 强制重绘（链接未变但凭证状态变了时用）
     */
    function renderQr(force) {
        var qrReady = allReady() && !!state.subUrl;
        if (!qrReady) {
            lastQrUrl = "";
            el.qrFrame.classList.add("is-empty");
            el.subQrBox.textContent = "";
            el.qrCaptionText.textContent = "初始化后生成";
            return;
        }

        el.qrFrame.classList.remove("is-empty");
        el.qrCaptionText.textContent = "手机扫码导入";
        if (!force && lastQrUrl === state.subUrl) return;

        el.subQrBox.textContent = "";
        if (!window.WarpQR || typeof window.WarpQR.toSvg !== "function") {
            lastQrUrl = "";
            log("二维码组件未加载，已跳过二维码生成", "err");
            return;
        }
        try {
            var svg = window.WarpQR.toSvg(state.subUrl, {
                margin: 3,
                scale: 8,
                dark: "#1a1a1a",
                light: "#ffffff"
            });
            el.subQrBox.innerHTML = svg;
            lastQrUrl = state.subUrl;
        } catch (e) {
            lastQrUrl = "";
            log("生成二维码失败：" + (e && e.message ? e.message : e), "err");
        }
    }

    /* ------------------------------ 确认弹窗 ------------------------------ */

    /* consented：用户是否已在本次弹窗里勾选同意条款（纯前端布尔标记，只用于放行确认按钮）；
     * requireConsent：本次弹窗是否要求同意条款；每次打开都会重置，见 resetConsent。
     * 注意：「同意与否」仅在前端判断，不随 /api/reg 请求发送（线上后端由用户自行更新，
     * 前端不得改变请求契约，见 registerStage 的请求体只有 {stage}）。 */
    var modalState = {
        resolve: null,
        lastFocus: null,
        closeTimer: null,
        requireConsent: false,
        consented: false
    };

    /**
     * 重置条款同意区：按需显隐并清空上一次的勾选状态。
     * 每次 openConfirm 都调用，保证重新打开时复选框一定是未勾选、
     * 确认按钮在需要同意时一定是禁用态（不残留上次的同意结果）。
     * @param {boolean} required 本次弹窗是否要求用户同意 Cloudflare WARP 条款
     */
    function resetConsent(required) {
        modalState.requireConsent = !!required;
        modalState.consented = false;
        if (el.modalConsent) el.modalConsent.hidden = !required;
        if (el.modalConsentCheck) el.modalConsentCheck.checked = false;
        // 仅用于把「待同意」禁用态与「执行中」禁用态的鼠标反馈区分开（见 app.css）
        if (el.modal) el.modal.classList.toggle("is-consent-gated", !!required);
    }

    /* 可聚焦节点：显式用 a[href] 而不是 [href]，否则会命中 SVG 里的 <use href>（不可聚焦，
     * 把焦点送进去会直接掉到 body，焦点陷阱就失效了）。 */
    function modalFocusable() {
        var nodes = el.modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].offsetParent !== null) out.push(nodes[i]);
        }
        return out;
    }

    function buildImpactItem(item) {
        var li = document.createElement("li");
        if (item.tone) li.className = item.tone;

        var svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("class", "icon");
        svg.setAttribute("aria-hidden", "true");
        var use = document.createElementNS(SVG_NS, "use");
        use.setAttribute("href", "#" + (item.icon || "i-info"));
        svg.appendChild(use);

        var span = document.createElement("span");
        span.textContent = item.text;

        li.appendChild(svg);
        li.appendChild(span);
        return li;
    }

    /**
     * 打开确认弹窗并等待用户选择（不用原生 confirm）。
     * @param {{kicker?: string, icon?: string, iconClass?: string, title?: string, desc?: string,
     *          impactTitle?: string, impact?: Array<{text: string, icon?: string, tone?: string}>,
     *          confirmText?: string, confirmClass?: string, cancelText?: string,
     *          requireConsent?: boolean}} opts
     *        requireConsent=true 时显示「Cloudflare 1.1.1.1/WARP 条款同意区」，
     *        未勾选同意前确认按钮保持禁用；勾选结果只记在 modalState.consented（纯前端判断）。
     * @returns {Promise<boolean>} true = 确认，false = 取消 / 关闭
     */
    function openConfirm(opts) {
        return new Promise(function (resolve) {
            if (modalState.resolve) {
                var prev = modalState.resolve;
                modalState.resolve = null;
                prev(false);
            }
            window.clearTimeout(modalState.closeTimer);
            modalState.lastFocus = document.activeElement && typeof document.activeElement.focus === "function"
                ? document.activeElement : null;
            modalState.resolve = resolve;

            // 条款同意区：每次打开都先重置（复选框未勾选、不残留上次的同意状态）
            resetConsent(!!opts.requireConsent);

            el.modalKicker.textContent = opts.kicker || "Confirm";
            el.modalTitle.textContent = opts.title || "确认操作";
            el.modalDesc.textContent = opts.desc || "";
            setClass(el.modalIcon, "modal-icon" + (opts.iconClass ? " " + opts.iconClass : ""));
            el.modalIconUse.setAttribute("href", "#" + (opts.icon || "i-alert-triangle"));

            el.modalImpactList.textContent = "";
            if (opts.impact && opts.impact.length) {
                el.modalImpact.hidden = false;
                el.modalImpactTitle.textContent = opts.impactTitle || "影响范围";
                for (var i = 0; i < opts.impact.length; i++) {
                    el.modalImpactList.appendChild(buildImpactItem(opts.impact[i]));
                }
            } else {
                el.modalImpact.hidden = true;
            }

            el.modalCancel.textContent = opts.cancelText || "取消";
            el.modalConfirm.textContent = opts.confirmText || "确认";
            setClass(el.modalConfirm, "btn " + (opts.confirmClass || "btn-primary"));
            // 需要同意条款时确认按钮初始禁用，勾选后由复选框的 change 处理器启用
            el.modalConfirm.disabled = modalState.requireConsent;
            el.modalCancel.disabled = false;
            el.modalClose.disabled = false;

            el.modalBackdrop.hidden = false;
            document.body.classList.add("modal-open");
            // 触发过渡
            void el.modalBackdrop.offsetWidth;
            el.modalBackdrop.classList.add("is-open");
            window.setTimeout(function () {
                if (modalState.resolve && !el.modalCancel.disabled) {
                    try { el.modalCancel.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
                }
            }, 30);
        });
    }

    function closeModal(confirmed) {
        if (!modalState.resolve) return;
        // 未勾选同意条款时不允许确认（按钮已禁用，这里再兜一层：回车 / 脚本触发也拦住）
        if (confirmed && modalState.requireConsent && !modalState.consented) return;
        var resolve = modalState.resolve;
        modalState.resolve = null;
        var lastFocus = modalState.lastFocus;
        el.modalBackdrop.classList.remove("is-open");
        document.body.classList.remove("modal-open");
        modalState.closeTimer = window.setTimeout(function () {
            el.modalBackdrop.hidden = true;
            // 确认后紧接初始化流程弹窗时，不再把焦点抢回后台按钮
            if (!wfModalState.open && lastFocus && document.contains(lastFocus)) {
                try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
            }
        }, 190);
        resolve(!!confirmed);
    }

    function bindModal() {
        el.modalConfirm.addEventListener("click", function () {
            closeModal(true);
        });
        el.modalCancel.addEventListener("click", function () {
            closeModal(false);
        });
        el.modalClose.addEventListener("click", function () {
            closeModal(false);
        });
        el.modalBackdrop.addEventListener("mousedown", function (ev) {
            if (ev.target === el.modalBackdrop) closeModal(false);
        });
        // 条款同意：勾选时记为已同意并解锁确认按钮，取消勾选则重新禁用（仅前端状态，不发送到后端）
        if (el.modalConsentCheck) {
            el.modalConsentCheck.addEventListener("change", function () {
                var checked = !!el.modalConsentCheck.checked;
                modalState.consented = !!(checked && modalState.requireConsent);
                el.modalConfirm.disabled = modalState.requireConsent ? !checked : false;
            });
        }
        document.addEventListener("keydown", function (ev) {
            if (!modalState.resolve) return;
            if (ev.key === "Escape") {
                ev.preventDefault();
                closeModal(false);
                return;
            }
            if (ev.key !== "Tab") return;
            var list = modalFocusable();
            if (!list.length) {
                ev.preventDefault();
                el.modal.focus();
                return;
            }
            var first = list[0];
            var last = list[list.length - 1];
            var active = document.activeElement;
            if (ev.shiftKey) {
                if (active === first || !el.modal.contains(active)) {
                    ev.preventDefault();
                    last.focus();
                }
            } else if (active === last || !el.modal.contains(active)) {
                ev.preventDefault();
                first.focus();
            }
        });
    }

    /* ------------------------------ 初始化流程弹窗 ------------------------------ */

    var wfModalState = { open: false, done: false, closeTimer: null };

    function wfFocusable() {
        var nodes = el.wfModal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].offsetParent !== null) out.push(nodes[i]);
        }
        return out;
    }

    function setStep(id, status, metricText, stateText) {
        var node = stepEls[id];
        if (!node) return;
        setClass(node, "wf-step is-" + status);
        var stateNode = node.querySelector(".wf-state");
        var metricNode = node.querySelector(".wf-metric");
        var defaults = { pending: "待执行", active: "进行中", done: "已完成", error: "失败" };
        if (stateNode) stateNode.textContent = stateText || defaults[status] || "待执行";
        if (metricNode && metricText !== undefined) metricNode.textContent = metricText;
    }

    function resetSteps() {
        setStep("wg", "pending", "等待开始");
        setStep("masque", "pending", "等待前一步完成");
    }

    function paintProgress(percent, title, stepCount, estimate) {
        var p = Math.max(0, Math.min(100, Math.round(percent)));
        el.wfPercent.textContent = p + "%";
        el.wfProgressFill.style.width = p + "%";
        el.wfProgress.setAttribute("aria-valuenow", String(p));
        if (title !== undefined) el.wfSummaryTitle.textContent = title;
        if (stepCount !== undefined) el.wfStepCount.textContent = stepCount;
        if (estimate !== undefined) el.wfEstimate.textContent = estimate;
    }

    function paintWfBadge(kind, text, running) {
        setClass(el.wfBadge, "chip is-" + kind);
        el.wfBadgeText.textContent = text;
        el.wfSummary.classList.toggle("is-running", !!running);
    }

    function setWfRunningChrome() {
        el.wfClose.hidden = true;
        el.wfDone.disabled = true;
        el.wfDoneIcon.hidden = true;
        el.wfDoneSpinner.hidden = false;
        el.wfDoneText.textContent = "执行中…";
    }

    function openWorkflowModal() {
        window.clearTimeout(wfModalState.closeTimer);
        wfModalState.open = true;
        wfModalState.done = false;

        el.wfTitle.textContent = "正在初始化";
        el.wfDesc.textContent = "依次注册 WireGuard 与 MASQUE 凭证。执行期间请保持页面打开。";
        el.wfFootNote.textContent = "流程约需 10–40 秒，请保持页面打开；完成后窗口会保留结果供你确认。";
        setWfRunningChrome();

        el.wfBackdrop.hidden = false;
        document.body.classList.add("modal-open");
        void el.wfBackdrop.offsetWidth;
        el.wfBackdrop.classList.add("is-open");
        window.setTimeout(function () {
            if (wfModalState.open) {
                try { el.wfModal.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
            }
        }, 30);
    }

    /**
     * 流程收尾：成功 → 显示耗时与「完成」；失败 → 展示失败阶段与原因、按钮变「关闭」。
     * 运行中（未 done）时窗口不可关闭：无 X、Esc / 遮罩无效。
     * @param {boolean} ok 是否全部成功
     * @param {{ms: number}|string|{message: string, partial: boolean, okCount: number, total: number, allFailed: boolean, ms?: number}} info
     *        成功时传 {ms}；失败时传错误文案，或带失败阶段汇总（含真实耗时）的明细对象
     */
    function finishWorkflowModal(ok, info) {
        wfModalState.done = true;
        el.wfClose.hidden = false;
        el.wfDone.disabled = false;
        el.wfDoneSpinner.hidden = true;

        if (ok) {
            var ms = info && typeof info.ms === "number" ? info.ms : 0;
            el.wfDoneIcon.hidden = false;
            var doneUse = el.wfDoneIcon.querySelector("use");
            if (doneUse) doneUse.setAttribute("href", "#i-check");
            el.wfDoneText.textContent = "完成";
            el.wfTitle.textContent = "初始化完成";
            el.wfDesc.textContent = "两类凭证与订阅链接均已就绪，可以关闭窗口继续使用。";
            el.wfFootNote.textContent = "流程已完成；关闭窗口后即可复制或扫码导入订阅。";
            paintWfBadge("ok", "已完成", false);
            paintProgress(100, "全部步骤已完成", "2 / 2 步", "耗时 " + (ms / 1000).toFixed(1) + " 秒");
        } else {
            // 兼容两种入参：字符串（中断原因）与明细对象（逐阶段注册后的汇总）
            var detail = info && typeof info === "object"
                ? info
                : { message: info || "未知错误", partial: false, okCount: 0, total: 0, allFailed: false };
            var message = detail.message || "未知错误";

            el.wfDoneIcon.hidden = true;
            el.wfDoneText.textContent = "关闭";
            el.wfTitle.textContent = "初始化未完成";

            if (typeof detail.ms === "number" && detail.ms > 0) {
                el.wfEstimate.textContent = "耗时 " + (detail.ms / 1000).toFixed(1) + " 秒";
            } else {
                el.wfEstimate.textContent = "已中断";
            }

            if (detail.partial) {
                // 部分阶段成功：如实说明本次已写入几个阶段，不把成功的结果说成没发生
                el.wfDesc.textContent = "部分阶段未完成：" + message + "。本次已成功写入 "
                    + detail.okCount + " / " + detail.total + " 个阶段；请关闭窗口查看运行日志后重试补齐。";
                el.wfFootNote.textContent = "可以关闭窗口，在运行日志中查看失败原因后重试补齐缺失阶段。";
                paintWfBadge("warn", "部分完成", false);
            } else {
                el.wfDesc.textContent = "流程中断：" + message + "。请关闭窗口查看运行日志后重试。";
                el.wfFootNote.textContent = "可以关闭窗口，在运行日志中查看失败原因后重试。";
                paintWfBadge("danger", detail.allFailed ? "未完成" : "已中断", false);
            }
        }

        window.setTimeout(function () {
            if (wfModalState.open) {
                try { el.wfDone.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
            }
        }, 40);
    }

    function closeWorkflowModal() {
        if (!wfModalState.open || !wfModalState.done) return;
        wfModalState.open = false;
        el.wfBackdrop.classList.remove("is-open");
        document.body.classList.remove("modal-open");
        wfModalState.closeTimer = window.setTimeout(function () {
            el.wfBackdrop.hidden = true;
            if (el.btnInit && typeof el.btnInit.focus === "function") {
                try { el.btnInit.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
            }
        }, 190);
    }

    function bindWorkflowModal() {
        el.wfDone.addEventListener("click", function () {
            if (wfModalState.done) closeWorkflowModal();
        });
        el.wfClose.addEventListener("click", function () {
            if (wfModalState.done) closeWorkflowModal();
        });
        el.wfBackdrop.addEventListener("mousedown", function (ev) {
            if (ev.target === el.wfBackdrop && wfModalState.done) closeWorkflowModal();
        });
        document.addEventListener("keydown", function (ev) {
            if (!wfModalState.open) return;
            if (ev.key === "Escape") {
                ev.preventDefault();
                if (wfModalState.done) closeWorkflowModal();
                return;
            }
            if (ev.key !== "Tab") return;
            var list = wfFocusable();
            if (!list.length) {
                ev.preventDefault();
                el.wfModal.focus();
                return;
            }
            var first = list[0];
            var last = list[list.length - 1];
            var active = document.activeElement;
            if (ev.shiftKey) {
                if (active === first || !el.wfModal.contains(active)) {
                    ev.preventDefault();
                    last.focus();
                }
            } else if (active === last || !el.wfModal.contains(active)) {
                ev.preventDefault();
                first.focus();
            }
        });
    }

    /* ------------------------------ 初始化流程（真实请求） ------------------------------ */

    /**
     * 注册单个阶段（POST /api/reg，body 只有 {stage}）。
     * 失败时把 error / tries 逐条写进日志，并抛出**原始失败原因**（不重复包前缀），
     * 由 autoInit 统一标记步骤 error 并拼成「WireGuard：<原因>」这样的汇总文案。
     * 注册链路细节由后端决定，这里只传阶段名；条款同意仅在前端判断，不随请求发送。
     * @param {"wg"|"masque"} stage
     * @returns {Promise<any>} /api/reg 响应体
     */
    async function registerStage(stage) {
        log("开始注册阶段 " + stage, "info");

        var r;
        try {
            r = await api("/api/reg", {
                method: "POST",
                body: { stage: stage }
            });
        } catch (e) {
            // 只上抛原始原因，弹窗文案统一由 autoInit 拼成「WireGuard：<原因>」
            throw new Error(e && e.message ? e.message : String(e));
        }

        if (r.status === 401) throw new Error("会话已失效，请重新登录");

        if (!r.ok) {
            var msg = errOf(r);
            log("阶段 " + stage + " 失败：" + msg, "err");
            if (r.body && r.body.tries && r.body.tries.length) {
                for (var t = 0; t < r.body.tries.length; t++) {
                    log("尝试记录：" + r.body.tries[t], "err");
                }
            }
            throw new Error(msg);
        }

        var b = r.body || {};
        var summary = stage === "wg" ? b.wg : b.masque;
        var elapsed = Number(b.elapsed) || 0;
        log("阶段 " + stage + " 成功：deviceId=" + ((summary && summary.deviceId) || "?")
            + "，上游请求 " + (b.tried || 0) + " 次，耗时 " + elapsed + "ms", "ok");
        if (b.partial && b.errors && b.errors.length) {
            for (var k = 0; k < b.errors.length; k++) {
                log("部分失败[" + b.errors[k].stage + "]：" + b.errors[k].message, "err");
            }
        }
        return b;
    }

    /**
     * 初始化总流程：逐阶段注册（wg → masque）→ 刷新整个面板数据。
     * 注册阶段逐段容错（与原版 runRegister 语义一致）：某段注册失败仍会继续其余待注册阶段，
     * 最后按「全部成功 / 部分失败 / 全部失败」收尾。
     * 所有失败都在内部消化：标记出错步骤、更新流程弹窗、写日志，绝不向上抛未捕获异常。
     * @param {string[]} stages 需要注册的阶段（缺失哪段补哪段；两段齐全时是重新初始化）
     */
    async function autoInit(stages) {
        if (state.running) return;

        var stagesToRun = stages.slice();
        var startedAt = Date.now();
        var currentStep = "wg";

        state.running = true;
        state.activeStep = PHASES[0];
        renderData();
        resetSteps();
        openWorkflowModal();
        paintWfBadge("accent", "进行中", true);
        paintProgress(0, "准备初始化流程…", "0 / 2 步", "预计 10–40 秒");
        log("初始化流程开始：" + (stagesToRun.length === 2
            ? "重新注册全部凭证"
            : "补注册 " + (stagesToRun.length ? stagesToRun.join("、") : "无") + " 阶段"), "info");

        try {
            /* 两步逐阶段注册：单阶段失败不阻断另一段 */
            var regResults = [];
            for (var i = 0; i < PHASES.length; i++) {
                var st = PHASES[i];
                var stepNo = i + 1;
                var endPct = PHASE_PCT[st];

                if (stagesToRun.indexOf(st) < 0) {
                    // 该阶段已有可用凭证：跳过而不是重复注册
                    setStep(st, "done", "已有凭证，无需重复注册", "已存在");
                    paintProgress(endPct, undefined, stepNo + " / 2 步");
                    log("阶段 " + st + " 已有凭证，跳过注册", "info");
                    continue;
                }

                currentStep = st;
                state.activeStep = st;
                setStep(st, "active", "正在注册 "
                    + (st === "wg" ? "WireGuard" : "MASQUE") + " 凭证…");
                paintProgress(endPct - 25, "正在执行第 " + stepNo + " / 2 步：" + STEP_LABEL[st], (stepNo - 1) + " / 2 步");
                renderData();

                try {
                    var regBody = await registerStage(st);
                    var regMs = Number(regBody && regBody.elapsed) || 0;
                    setStep(st, "done", "已就绪 · 耗时 " + (regMs / 1000).toFixed(1) + " 秒");
                    regResults.push({ stage: st, ok: true, message: "" });
                    // 每完成一段就刷新一次，面板与日志同步反映真实进度
                    await loadStatus(true);
                    renderData();
                } catch (stepErr) {
                    // 会话已失效没有继续的意义：交给外层 catch 统一收尾（那里会跳回登录页）
                    if (state.redirected) throw stepErr;
                    var stepMsg = stepErr && stepErr.message ? stepErr.message : String(stepErr);
                    setStep(st, "error", "注册失败，详见运行日志");
                    regResults.push({ stage: st, ok: false, message: stepMsg });
                    log("阶段 " + st + "（" + (st === "wg" ? "WireGuard" : "MASQUE")
                        + "）未能完成：" + stepMsg + "；继续执行后续阶段", "err");
                }

                // 失败也推进到本阶段锚点，保证后续阶段进度不倒退
                paintProgress(endPct, undefined, stepNo + " / 2 步");
                renderData();
            }

            var failed = [];
            var succeeded = [];
            for (var r = 0; r < regResults.length; r++) {
                if (regResults[r].ok) succeeded.push(regResults[r].stage);
                else failed.push(regResults[r]);
            }
            var elapsedMs = Date.now() - startedAt;

            if (!failed.length) {
                /* 全部成功 */
                state.running = false;
                state.activeStep = null;
                saveLastInit(elapsedMs);
                finishWorkflowModal(true, { ms: elapsedMs });
                log("初始化流程完成：耗时 " + (elapsedMs / 1000).toFixed(1) + " 秒，凭证与订阅链接已刷新", "ok");
            } else {
                /* 部分或全部阶段失败：不写 warp.lastInit，如实展示已成功/失败的阶段 */
                state.running = false;
                state.activeStep = null;

                var failText = "";
                for (var f = 0; f < failed.length; f++) {
                    failText += (f ? "；" : "") + (failed[f].stage === "wg" ? "WireGuard" : "MASQUE")
                        + "：" + failed[f].message;
                }
                var okLabels = "";
                for (var k = 0; k < succeeded.length; k++) {
                    okLabels += (k ? "、" : "") + (succeeded[k] === "wg" ? "WireGuard" : "MASQUE");
                }

                paintProgress(100, "流程已结束，存在未完成的阶段", "2 / 2 步");
                log("初始化流程结束：成功 " + succeeded.length + " / " + regResults.length + " 阶段"
                    + (okLabels ? "（" + okLabels + "）" : "") + "，失败 " + failed.length + " 阶段，耗时 "
                    + (elapsedMs / 1000).toFixed(1) + " 秒", "err");
                finishWorkflowModal(false, {
                    message: failText,
                    partial: succeeded.length > 0,
                    okCount: succeeded.length,
                    total: regResults.length,
                    allFailed: succeeded.length === 0,
                    ms: elapsedMs
                });
            }

            // 收尾刷新单独兜底：它失败也不能把流程弹窗的结论改写成另一种状态
            try {
                await refreshAll(true);
                renderQr(true);
            } catch (e3) {
                log("刷新面板数据失败：" + (e3 && e3.message ? e3.message : e3), "err");
            }
            renderData();
        } catch (e) {
            var failMsg = e && e.message ? e.message : String(e);
            state.running = false;
            state.activeStep = null;
            setStep(currentStep, "error", "执行失败，请查看运行日志");
            el.wfSummaryTitle.textContent = "流程已中断，未完成";
            paintWfBadge("danger", "已中断", false);
            log("初始化流程中断：" + failMsg, "err");
            finishWorkflowModal(false, failMsg);
            try {
                await refreshAll(true);
                renderQr(true);
            } catch (e2) {
                log("刷新状态失败：" + (e2 && e2.message ? e2.message : e2), "err");
            }
            renderData();
        }
    }

    /**
     * 初始化入口：两类凭证齐全时按「重新初始化」二次确认；否则只补缺失阶段。
     * 状态未知时先补取一次状态，仍拿不到就提示并中止。
     */
    async function onInit() {
        if (state.running) return;

        if (!state.status) {
            try {
                await loadStatus(true);
            } catch (e) {
                /* 网络异常同样按状态未知处理，由下面统一提示 */
            }
            renderData();
        }
        if (!state.status) {
            log("无法读取当前状态，请稍后重试", "err");
            toast("无法读取当前状态，请稍后重试", "err");
            return;
        }

        var s = state.status;
        var stages = [];
        var ok = false;

        if (s.wg && s.masque) {
            ok = await openConfirm({
                kicker: "Critical Operation",
                icon: "i-refresh",
                iconClass: "is-accent",
                title: "重新初始化全部凭证？",
                desc: "覆盖当前的 WireGuard 与 MASQUE 凭证。",
                impactTitle: "影响范围",
                impact: [
                    { text: "WireGuard 与 MASQUE 凭证将被覆盖", icon: "i-key", tone: "is-danger" },
                    { text: "已导入的客户端需要重新拉取订阅", icon: "i-refresh", tone: "is-accent" },
                    { text: "流程约需 10–40 秒，取决于注册服务响应速度", icon: "i-clock", tone: "" }
                ],
                confirmText: "重新初始化",
                confirmClass: "btn-primary",
                cancelText: "取消",
                requireConsent: true
            });
            if (!ok) return;
            stages = ["wg", "masque"];
        } else {
            if (!s.wg) stages.push("wg");
            if (!s.masque) stages.push("masque");

            ok = await openConfirm({
                kicker: "Initialization",
                icon: "i-zap",
                iconClass: "is-accent",
                title: "开始初始化注册？",
                desc: "将依次注册 WireGuard 与 MASQUE 凭证，注册请求会自动选择可用的注册服务。",
                impactTitle: "流程说明",
                impact: [
                    { text: "注册请求会自动切换可用通道，失败时自动重试", icon: "i-nodes", tone: "is-accent" },
                    { text: "注册 " + stages.length + " 个凭证，完成后生成订阅链接", icon: "i-shield", tone: "is-accent" },
                    { text: "通常需要 10–40 秒，页面会分步显示进度", icon: "i-clock", tone: "" }
                ],
                confirmText: "开始初始化",
                confirmClass: "btn-primary",
                cancelText: "取消",
                requireConsent: true
            });
            if (!ok) return;
        }

        await autoInit(stages);
    }

    /* ------------------------------ 订阅操作 ------------------------------ */

    async function copySub() {
        if (!allReady() || !state.subUrl) {
            toast("订阅链接尚未就绪，请先完成初始化", "info");
            return;
        }
        var ok = await copyText(state.subUrl);
        if (ok) {
            log("订阅链接已复制到剪贴板", "ok");
            toast("订阅链接已复制", "ok");
            flashCopied(el.btnCopySub);
        } else {
            log("订阅链接复制失败，请手动选中输入框内容复制", "err");
            toast("复制失败，请手动选中链接复制", "err");
        }
    }

    function importClash() {
        if (!allReady() || !state.subUrl) {
            toast("订阅链接尚未就绪，请先完成初始化", "info");
            return;
        }
        // 走 clash:// 协议直接唤起客户端导入，不新开标签页
        window.location.href = "clash://install-config?url=" + encodeURIComponent(state.subUrl);
        log("正在唤起 Clash 客户端导入订阅", "info");
    }

    function importShadowrocket() {
        if (!allReady() || !state.subUrl) {
            toast("订阅链接尚未就绪，请先完成初始化", "info");
            return;
        }
        // 走 shadowrocket://add/sub:// 唤起小火箭添加订阅（同一订阅地址，服务端按 UA 返回小火箭格式）
        window.location.href = "shadowrocket://add/sub://" + window.btoa(state.subUrl);
        log("正在唤起小火箭（Shadowrocket）导入订阅", "info");
    }

    async function resetSub() {
        if (state.running) {
            toast("初始化流程运行中，请稍候再重置订阅", "info");
            return;
        }
        if (!allReady() || !state.subUrl) {
            toast("订阅链接尚未就绪，请先完成初始化", "info");
            return;
        }

        var ok = await openConfirm({
            kicker: "Critical Operation",
            icon: "i-alert-triangle",
            iconClass: "is-danger",
            title: "重置订阅链接？",
            desc: "当前订阅链接会立即失效，已导入的客户端将无法继续拉取配置。",
            impactTitle: "影响范围",
            impact: [
                { text: "旧链接立即失效，无法再拉取配置", icon: "i-alert-triangle", tone: "is-danger" },
                { text: "已导入的客户端需要重新添加新链接", icon: "i-refresh", tone: "is-danger" },
                { text: "新链接会立即生成，可重新复制或扫码", icon: "i-check-circle", tone: "is-accent" }
            ],
            confirmText: "确认重置",
            confirmClass: "btn-danger-solid",
            cancelText: "取消"
        });
        if (!ok) return;

        el.btnResetSub.disabled = true;
        var span = el.btnResetSub.querySelector("span");
        if (span) span.textContent = "正在重置…";
        log("正在重置订阅链接…", "info");

        try {
            var r = await api("/api/subtoken/reset", { method: "POST" });
            if (!r.ok) {
                log("重置订阅链接失败：" + errOf(r), "err");
                toast("重置订阅链接失败：" + errOf(r), "err");
                return;
            }
            state.subUrl = (r.body && r.body.subUrl) || "";
            renderData();
            renderQr(true);
            log("订阅链接已重置，旧链接已失效，新链接已生成", "ok");
            toast("订阅链接已重置，旧链接已失效", "ok");
            await loadStatus(true);
            renderData();
            renderQr(true);
        } catch (e) {
            log("重置订阅链接失败：" + (e && e.message ? e.message : e), "err");
            toast("重置订阅链接失败，请稍后重试", "err");
        } finally {
            if (span) span.textContent = "重置链接";
            el.btnResetSub.disabled = state.running || !state.subUrl;
        }
    }

    async function logout() {
        if (state.running) {
            toast("初始化流程运行中，请等待完成后再退出", "info");
            return;
        }

        var ok = await openConfirm({
            kicker: "Session",
            icon: "i-logout",
            iconClass: "is-neutral",
            title: "退出当前登录？",
            desc: "退出后需要重新输入管理员密码才能进入控制台。",
            impact: [],
            confirmText: "退出登录",
            confirmClass: "btn-dark",
            cancelText: "取消"
        });
        if (!ok) return;

        state.redirected = true; // 主动退出：不再触发会话失效的二次跳转
        try {
            await api("/api/logout", { method: "POST" });
        } catch (e) {
            /* 退出失败也照样跳转，Cookie 由服务端下发清除 */
        }
        location.replace("/");
    }

    /* ------------------------------ 凭证操作 ------------------------------ */

    /**
     * 复制某段凭证的公钥或私钥。密钥值只进剪贴板，日志只记动作与结果。
     * @param {"wg"|"masque"} stage 阶段名
     * @param {"pub"|"priv"} which 复制公钥还是私钥
     * @param {HTMLElement} [btn] 触发按钮（用于「已复制」反馈）
     */
    async function copyKey(stage, which, btn) {
        var item = state.keys ? state.keys[stage] : null;
        var label = (stage === "wg" ? "WireGuard" : "MASQUE") + (which === "pub" ? " 公钥" : " 私钥");
        var value = item ? (which === "pub" ? item.publicKey : item.privateKey) : "";
        if (!value) {
            log("尚未读取到 " + label + "，请先刷新状态", "err");
            toast("尚未读取到 " + label, "err");
            return;
        }
        var ok = await copyText(value);
        if (ok) {
            log(label + "已复制到剪贴板", "ok");
            toast(label + "已复制", "ok");
            flashCopied(btn);
        } else {
            log(label + "复制失败，请手动选中文本复制", "err");
            toast("复制失败，请手动选中文本复制", "err");
        }
    }

    /* ------------------------------ 刷新 ------------------------------ */

    async function refreshStatus() {
        if (el.btnRefresh.disabled) return;
        if (state.running) {
            toast("初始化流程运行中，完成后会自动同步状态", "info");
            return;
        }

        var icon = el.btnRefresh.querySelector("svg");
        el.btnRefresh.disabled = true;
        if (icon) icon.classList.add("spin");

        try {
            await refreshAll(false);
            renderQr(true);
            var count = credCount();
            if (allReady()) {
                log("实例状态已刷新：凭证 " + count + " / 2 就绪，订阅链接有效", "ok");
            } else {
                log("实例状态已刷新：凭证 " + count + " / 2，尚未初始化完成", "info");
            }
            toast("状态已刷新", "ok");
        } catch (e) {
            log("刷新失败：" + (e && e.message ? e.message : e), "err");
            toast("刷新失败，请稍后重试", "err");
        } finally {
            if (icon) icon.classList.remove("spin");
            el.btnRefresh.disabled = false;
        }
    }

    /* ------------------------------ 事件绑定 ------------------------------ */

    /** 把异步处理函数包成永不向外抛错的点击回调。 */
    function runSafely(fn) {
        return function () {
            try {
                var out = fn();
                if (out && typeof out.then === "function") {
                    out.catch(function (e) {
                        log("操作异常：" + (e && e.message ? e.message : e), "err");
                    });
                }
            } catch (e) {
                log("操作异常：" + (e && e.message ? e.message : e), "err");
            }
        };
    }

    function bind() {
        bindModal();
        bindWorkflowModal();
        bindChain();

        el.btnInit.addEventListener("click", runSafely(onInit));
        el.btnResetSub.addEventListener("click", runSafely(resetSub));
        el.btnLogout.addEventListener("click", runSafely(logout));
        el.btnRefresh.addEventListener("click", runSafely(refreshStatus));
        el.btnCopySub.addEventListener("click", runSafely(copySub));
        el.btnImportClash.addEventListener("click", runSafely(importClash));
        el.btnImportShadowrocket.addEventListener("click", runSafely(importShadowrocket));
        el.btnCopyLogs.addEventListener("click", runSafely(copyLogs));
        el.btnClearLogs.addEventListener("click", runSafely(clearLogs));

        var actions = document.querySelectorAll("[data-action]");
        for (var i = 0; i < actions.length; i++) {
            (function (btn) {
                var action = btn.getAttribute("data-action");
                var stage = btn.getAttribute("data-cred");
                btn.addEventListener("click", function () {
                    if (action === "copy-pub") copyKey(stage, "pub", btn);
                    else if (action === "copy-priv") copyKey(stage, "priv", btn);
                });
            })(actions[i]);
        }
    }

    /* ------------------------------ 链式管理 ------------------------------ */

    /* 版本门控阈值：/version 的 Version 最后一段数字 >= 该值才展示链式管理。
       旧版后端没有 /api/check、/api/chain，隐藏状态下不发起任何链式请求。 */
    var CHAIN_MIN_BUILD = 20261227160310;

    /* CM 代理池三个列表（第三方源，走 fetchWithAutoMirror 多源抢占拉取）
       前端自动汇总三种协议，不再让用户选协议 */
    var CHAIN_CM_LISTS = {
        socks5: "https://raw.githubusercontent.com/EDT-Pages/Proxy-List/main/data/socks5.json",
        http: "https://raw.githubusercontent.com/EDT-Pages/Proxy-List/main/data/http.json",
        https: "https://raw.githubusercontent.com/EDT-Pages/Proxy-List/main/data/https.json"
    };
    var CHAIN_CM_PROTOCOLS = ["socks5", "http", "https"];
    /* 地区选项按大洲分组；键为上游条目的 continent 字段（缺失归为 OTHER） */
    var CHAIN_CM_CONTINENTS = {
        AS: { name: "亚洲", emoji: "🌏", order: 1 },
        EU: { name: "欧洲", emoji: "🌍", order: 2 },
        NA: { name: "北美洲", emoji: "🌎", order: 3 },
        SA: { name: "南美洲", emoji: "🌎", order: 4 },
        AF: { name: "非洲", emoji: "🌍", order: 5 },
        OC: { name: "大洋洲", emoji: "🌏", order: 6 },
        AN: { name: "南极洲", emoji: "❄️", order: 7 },
        OTHER: { name: "其他", emoji: "🌍", order: 8 }
    };
    var RAW_GITHUB_PREFIX = "https://raw.githubusercontent.com";
    var RAW_MIRROR_DOMAINS = [
        "https://github.090227.xyz/raw.githubusercontent.com",
        "https://github.cmliussss.com/raw.githubusercontent.com",
        "https://github.cmliussss.net/raw.githubusercontent.com"
    ];

    /* 与后端一致：mihomo 保留名 / WARP 节点名形态 / VPN Gate 节点名形态 */
    var CHAIN_RESERVED_NAMES = ["🚀 节点选择", "⚡ 自动选择", "🏠 落地选择", "DIRECT", "REJECT", "GLOBAL", "PASS"];
    var CHAIN_WARP_LABELS = ["AmneziaWG", "MASQUE_H2", "MASQUE_H3"];
    var CHAIN_WARP_NAME_RE = /^(?:AmneziaWG|MASQUE_H2|MASQUE_H3)(?:-\d+)+$/;
    var CHAIN_VPNGATE_NAME_RE = /-(?:住宅|机房)-\d+$/;
    /* CM 池条目验证并发度 / 已添加节点全部测试并发度 */
    var CHAIN_CM_CHECK_WORKERS = 6;
    var CHAIN_TEST_ALL_WORKERS = 4;
    /* 单节点测试容错：同一次测试最多尝试 3 次（任一次成功即判可用），失败间隔 400ms */
    var CHAIN_TEST_MAX_ATTEMPTS = 3;
    var CHAIN_TEST_RETRY_DELAY = 400;
    /* 测试结果浏览器缓存：localStorage 键 + 有效期 5 分钟（只存 ok / fail，不存 testing） */
    var CHAIN_TEST_CACHE_KEY = "warp.chain.test.cache.v1";
    var CHAIN_TEST_CACHE_TTL = 5 * 60 * 1000;

    var chainEl = {};
    var chainKeydownBound = false;
    var chainSortBound = false;

    /* 拖拽排序（Pointer Events）：长按提起阈值 / 位移阈值 / 贴边自动滚动 / 浮卡避让 */
    var CHAIN_HOLD_MS = 420;
    var CHAIN_MOUSE_SLOP = 5;
    var CHAIN_TOUCH_SLOP = 10;
    var CHAIN_AUTOSCROLL_EDGE = 76;
    var CHAIN_AUTOSCROLL_STEP = 16;
    var CHAIN_GHOST_OFFSET = 28;
    var CHAIN_FLIP_MS = 200;
    /* 行内二次确认：点「删除」变「确定」，超过该时长未再点自动还原 */
    var CHAIN_DELETE_CONFIRM_MS = 4000;

    /* 按压态：{pointerId, id, mode(mouse|touch), x0, y0, card, timer} */
    var chainPress = null;
    /* 拖拽态：{id, fromIndex, slot, mode(mouse|touch|long|keyboard), pointerId, ghost, ox, oy, lastX, lastY, card, slotEl} */
    var chainDragState = null;
    var chainAutoScrollRaf = 0;
    var chainAnnounceTimer = 0;

    /** 缓存链式管理相关 DOM（脚本位于 body 尾部，调用时节点已存在）。 */
    function cacheChainEls() {
        chainEl = {
            panel: $("chain-panel"),
            meta: $("chain-meta"),
            summary: $("chain-summary"),
            list: $("chain-list"),
            empty: $("chain-empty"),
            sortHud: $("sort-hud"),
            hudName: $("hud-name"),
            hudPos: $("hud-pos"),
            hudHint: $("hud-hint"),
            srLive: $("chain-sr-live"),
            btnAdd: $("btn-chain-add"),
            btnTestAll: $("btn-chain-test-all"),
            modalBackdrop: $("chain-modal-backdrop"),
            modal: $("chain-modal"),
            modalClose: $("chain-modal-close"),
            modeCustom: $("chain-mode-custom"),
            modeCm: $("chain-mode-cm"),
            paneCustom: $("chain-pane-custom"),
            paneCm: $("chain-pane-cm"),
            name: $("chain-name"),
            nameError: $("chain-name-error"),
            protocol: $("chain-protocol"),
            protocolHint: $("chain-protocol-hint"),
            port: $("chain-port"),
            host: $("chain-host"),
            username: $("chain-username"),
            password: $("chain-password"),
            passToggle: $("chain-pass-toggle"),
            formError: $("chain-form-error"),
            btnCheck: $("btn-chain-check"),
            btnCheckText: $("btn-chain-check-text"),
            btnSubmit: $("btn-chain-submit"),
            checkResult: $("chain-check-result"),
            preview: $("chain-url-preview"),
            previewCode: $("chain-preview-code"),
            previewExtra: $("chain-preview-extra"),
            cmRegion: $("chain-cm-region"),
            cmSummary: $("chain-cm-summary"),
            cmLoad: $("btn-chain-cm-load"),
            cmOnlyUsable: $("chain-cm-only-usable"),
            cmStatus: $("chain-cm-status"),
            cmEmpty: $("chain-cm-empty"),
            cmList: $("chain-cm-list")
        };
    }

    function chainErrText(err) {
        if (!err) return "未知错误";
        return err && err.message ? err.message : String(err);
    }

    /** 取 Version 最后一段数字；非数字 / 缺失返回 0。 */
    function chainBuildNumber(raw) {
        if (typeof raw !== "string") return 0;
        var parts = raw.split(".");
        var tail = parts.length ? parts[parts.length - 1] : "";
        if (!/^\d+$/.test(tail)) return 0;
        var num = Number(tail);
        return isFinite(num) ? num : 0;
    }

    /** 构造小图标节点（与 toast 用法一致，避免 innerHTML）。 */
    function chainIcon(id) {
        var svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("class", "icon");
        svg.setAttribute("aria-hidden", "true");
        var use = document.createElementNS(SVG_NS, "use");
        use.setAttribute("href", "#" + id);
        svg.appendChild(use);
        return svg;
    }

    /** 版本达标后启用面板：移除 hidden 并加载列表（此前不得发任何链式请求）。 */
    function enableChainPanel() {
        if (state.chain.enabled) return;
        state.chain.enabled = true;
        if (chainEl.panel) chainEl.panel.hidden = false;
        // 列表到位前先按空态展示：摘要行整行隐藏，避免与 #chain-empty 出现两句同义文案
        if (chainEl.meta) chainEl.meta.hidden = true;
        log("已启用链式管理（后端版本 " + (state.chain.version || "未知") + "）", "info");
        loadChainList();
    }

    /* ---------- 测试结果缓存（localStorage，5 分钟有效期） ---------- */

    /** 读取缓存映射；localStorage 不可用 / 内容损坏 / 非普通对象一律降级为空映射（不抛错）。 */
    function chainCacheReadAll() {
        try {
            if (!window || !window.localStorage) return {};
            var raw = window.localStorage.getItem(CHAIN_TEST_CACHE_KEY);
            if (!raw) return {};
            var data = JSON.parse(raw);
            if (!data || typeof data !== "object" || Array.isArray(data)) return {};
            return data;
        } catch (e) {
            return {};
        }
    }

    function chainCacheSaveAll(map) {
        try {
            if (!window || !window.localStorage) return;
            window.localStorage.setItem(CHAIN_TEST_CACHE_KEY, JSON.stringify(map || {}));
        } catch (e) {
            /* 隐私模式 / 配额不足：缓存仅在本次内存生效 */
        }
    }

    /**
     * 把一条缓存记录归一化成测试状态；超过 5 分钟有效期、时间戳异常或结构非法返回 null。
     * @param {any} entry 缓存条目 {ts, status}
     * @param {number} [now] 当前时间戳（毫秒），缺省取 Date.now()
     * @returns {object|null} 可用的测试状态（仅 ok / fail）
     */
    function chainCacheEntryStatus(entry, now) {
        if (!entry || typeof entry !== "object") return null;
        var ts = Number(entry.ts);
        var current = typeof now === "number" ? now : Date.now();
        if (!isFinite(ts) || ts <= 0) return null;
        var age = current - ts;
        if (age < 0 || age > CHAIN_TEST_CACHE_TTL) return null;
        var st = entry.status;
        if (!st || typeof st !== "object") return null;
        if (st.state === "ok") {
            return {
                state: "ok",
                ms: Number(st.ms) || 0,
                error: "",
                ip: typeof st.ip === "string" ? st.ip : "",
                country: typeof st.country === "string" ? st.country : "",
                /* 旧缓存条目没有 geo 字段：缺失按空串处理，卡片自动降级为「只有 IP」 */
                countryCode: typeof st.countryCode === "string" ? st.countryCode : "",
                city: typeof st.city === "string" ? st.city : ""
            };
        }
        if (st.state === "fail") {
            return { state: "fail", ms: 0, error: st.error ? String(st.error) : "验证失败" };
        }
        return null;
    }

    /** 把一次测试结果写入缓存（仅 ok / fail；testing 状态不缓存）。 */
    function chainCacheStoreResult(id, status) {
        if (!id || !status) return;
        if (status.state !== "ok" && status.state !== "fail") return;
        var map = chainCacheReadAll();
        if (status.state === "ok") {
            map[id] = {
                ts: Date.now(),
                status: {
                    state: "ok",
                    ms: Number(status.ms) || 0,
                    error: "",
                    ip: status.ip ? String(status.ip) : "",
                    country: status.country ? String(status.country) : "",
                    countryCode: status.countryCode ? String(status.countryCode) : "",
                    city: status.city ? String(status.city) : ""
                }
            };
        } else {
            map[id] = {
                ts: Date.now(),
                status: { state: "fail", ms: 0, error: status.error ? String(status.error) : "验证失败" }
            };
        }
        chainCacheSaveAll(map);
    }

    /** 删除单个节点的缓存（节点被删除时调用）。 */
    function chainCacheDrop(id) {
        if (!id) return;
        var map = chainCacheReadAll();
        if (!Object.prototype.hasOwnProperty.call(map, id)) return;
        delete map[id];
        chainCacheSaveAll(map);
    }

    /* ---------- 已添加节点列表 ---------- */

    function findChainNodeById(id) {
        for (var i = 0; i < state.chain.nodes.length; i += 1) {
            if (state.chain.nodes[i] && state.chain.nodes[i].id === id) return state.chain.nodes[i];
        }
        return null;
    }

    /**
     * 节点测试状态 → 展示信息（供状态 chip、aria-label、title 共用）。
     * 语义约定：ms 是 Cloudflare 边缘节点到代理的探测耗时，只表示可用性，不代表实际速度。
     * @param {object} node 链式节点
     */
    function chainStatusInfo(node) {
        var st = node && node.id ? state.chain.statuses[node.id] : null;
        if (!st || st.state === "idle") {
            return { state: "idle", text: "未测试", cls: "is-muted", full: "尚未测试" };
        }
        if (st.state === "testing") {
            var attempt = Number(st.attempt) || 0;
            var retryFull = attempt > 1
                ? "正在验证代理可用性（第 " + attempt + "/" + CHAIN_TEST_MAX_ATTEMPTS + " 次尝试）"
                : "正在验证代理可用性";
            return { state: "testing", text: "测试中…", cls: "is-warn", full: retryFull, spin: true };
        }
        if (st.state === "ok") {
            var ms = Number(st.ms) || 0;
            var geoParts = [];
            if (st.country) geoParts.push(String(st.country));
            if (st.city) geoParts.push(String(st.city));
            var geoText = geoParts.join(" · ");
            var ipPart = st.ip
                ? " · 落地 IP " + String(st.ip) + (geoText ? "（" + geoText + "）" : "")
                : "";
            return {
                state: "ok",
                text: "可用 · " + ms + " ms",
                cls: "is-ok",
                full: "可用 · " + ms + " 毫秒" + ipPart
                    + "（Cloudflare 边缘节点到代理的探测耗时，仅表示可用，不代表实际速度）"
            };
        }
        var reason = st.error ? String(st.error) : "验证失败";
        /* 卡片 chip 只写「不可用」，完整原因交给 title / aria-label，避免撑宽标签行 */
        return { state: "fail", text: "不可用", cls: "is-danger", full: "不可用：" + reason };
    }

    /** 卡片读屏文案：位次 + 名称 + 状态全文 + 键盘排序提示。 */
    function chainCardAria(node, index) {
        var info = chainStatusInfo(node);
        var pos = (typeof index === "number" && index >= 0 ? index : 0) + 1;
        return "第 " + pos + " 位 " + (node && node.name ? node.name : "") + "，" + info.full
            + "。按空格或回车提起并调整顺序";
    }

    /**
     * 落地 IP 胶囊（点击复制）。
     * @param {string} ip /api/check 返回的落地出口 IP
     * @returns {HTMLElement}
     */
    function chainIpPill(ip) {
        var text = String(ip || "");
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ip-pill";
        btn.setAttribute("data-act", "copy-ip");
        btn.setAttribute("data-ip", text);
        btn.setAttribute("title", "点击复制落地 IP");
        btn.setAttribute("aria-label", "复制落地 IP " + text);
        var key = document.createElement("span");
        key.className = "ip-pill-k";
        key.textContent = "落地 IP";
        btn.appendChild(key);
        var val = document.createElement("code");
        val.className = "ip-pill-v";
        val.textContent = text;
        btn.appendChild(val);
        var icon = chainIcon("i-copy");
        icon.setAttribute("class", "icon ip-pill-copy");
        btn.appendChild(icon);
        btn.addEventListener("click", function () { chainCopyIp(btn); });
        return btn;
    }

    /** 落地地区徽标：[countryCode] 城市；三项全缺时返回 null（不占位）。 */
    function chainGeoNode(st) {
        if (!st) return null;
        if (!st.countryCode && !st.city && !st.country) return null;
        var wrap = document.createElement("span");
        wrap.className = "ip-geo";
        var titleParts = [];
        if (st.country) titleParts.push(String(st.country));
        if (st.city) titleParts.push(String(st.city));
        var title = titleParts.join(" · ") + (st.countryCode ? "（" + String(st.countryCode) + "）" : "");
        wrap.setAttribute("title", title);
        if (st.countryCode) {
            var cc = document.createElement("span");
            cc.className = "geo-cc";
            cc.textContent = String(st.countryCode);
            wrap.appendChild(cc);
        }
        var city = document.createElement("span");
        city.className = "geo-city";
        city.textContent = String(st.city || st.country || "");
        wrap.appendChild(city);
        return wrap;
    }

    /**
     * 落地 IP 行（链式卡片 / CM 条目共用）：可用且有 ip → 胶囊；其余按状态给占位文案。
     * @param {HTMLElement} wrap 容器（会被清空后重建）
     * @param {object|null} st 测试状态
     * @param {string} [pendingText] 未测试 / 待验证时的占位文案
     */
    function chainFillIpLine(wrap, st, pendingText) {
        if (!wrap) return;
        wrap.textContent = "";
        var phase = st && st.state ? String(st.state) : "idle";
        if (phase === "ok" && st && st.ip) {
            wrap.appendChild(chainIpPill(st.ip));
            return;
        }
        if (phase === "testing") {
            var testing = document.createElement("span");
            testing.className = "ip-empty";
            var spin = document.createElement("span");
            spin.className = "chip-spin";
            spin.setAttribute("aria-hidden", "true");
            testing.appendChild(spin);
            var testingText = document.createElement("span");
            testingText.textContent = "正在获取落地 IP…";
            testing.appendChild(testingText);
            wrap.appendChild(testing);
            return;
        }
        if (phase === "fail" || phase === "ok") {
            var fail = document.createElement("span");
            fail.className = "ip-empty is-fail";
            fail.setAttribute("title", st && st.error ? String(st.error) : "验证失败");
            fail.textContent = "未获取到落地 IP";
            wrap.appendChild(fail);
            return;
        }
        var idle = document.createElement("span");
        idle.className = "ip-empty";
        idle.textContent = pendingText || "未测试 · 暂无落地 IP";
        wrap.appendChild(idle);
    }

    /**
     * 卡片第二行：落地 IP 胶囊（+ 地区徽标）；未测试 / 测试中 / 不可用给三态占位。
     * @param {HTMLElement} wrap .chain-card-meta 容器（会被清空后重建）
     * @param {object} node 链式节点
     */
    function chainFillCardMeta(wrap, node) {
        if (!wrap) return;
        var st = node && node.id ? state.chain.statuses[node.id] : null;
        chainFillIpLine(wrap, st);
        if (st && st.state === "ok" && st.ip) {
            var geo = chainGeoNode(st);
            if (geo) wrap.appendChild(geo);
        }
    }

    /** 点击落地 IP 胶囊：复制到剪贴板并给出「已复制」反馈（剪贴板不可用也不报错）。 */
    function chainCopyIp(btn) {
        if (!btn) return;
        var ip = btn.getAttribute("data-ip") || "";
        if (!ip) return;
        try {
            if (typeof navigator !== "undefined" && navigator && navigator.clipboard && navigator.clipboard.writeText) {
                var pr = navigator.clipboard.writeText(ip);
                if (pr && typeof pr.catch === "function") pr.catch(function () { /* 剪贴板不可用时仍给出复制反馈 */ });
            }
        } catch (e) {
            /* 忽略：权限被拒 / 非安全上下文 */
        }
        if (btn.classList) btn.classList.add("is-copied");
        var key = null;
        var use = null;
        try {
            key = typeof btn.querySelector === "function" ? btn.querySelector(".ip-pill-k") : null;
            use = typeof btn.querySelector === "function" ? btn.querySelector("use") : null;
        } catch (e) {
            key = null;
            use = null;
        }
        if (key) key.textContent = "已复制";
        if (use) use.setAttribute("href", "#i-check");
        if (btn._chainCopyTimer) window.clearTimeout(btn._chainCopyTimer);
        btn._chainCopyTimer = window.setTimeout(function () {
            if (btn.classList) btn.classList.remove("is-copied");
            if (key) key.textContent = "落地 IP";
            if (use) use.setAttribute("href", "#i-copy");
        }, 1800);
        toast("已复制落地 IP " + ip, "ok");
    }

    /** 单张卡片的局部刷新：状态 chip / 落地 IP 行 / 按钮可用性 / 读屏文案。 */
    function updateChainItem(node) {
        if (!node || !node.id) return;
        var refs = state.chain.itemEls[node.id];
        if (!refs) return;
        var info = chainStatusInfo(node);
        if (refs.status) {
            setClass(refs.status, "chip chain-status " + info.cls);
            refs.status.setAttribute("title", info.full);
            refs.status.setAttribute("aria-label", info.full);
            /* 状态图标可能是圆点或 spinner：整组重建保证切换干净 */
            refs.status.textContent = "";
            var lead = document.createElement("span");
            lead.className = info.spin ? "chip-spin" : "chip-dot";
            lead.setAttribute("aria-hidden", "true");
            refs.status.appendChild(lead);
            refs.status.appendChild(refs.statusText);
        }
        if (refs.statusText) refs.statusText.textContent = info.text;
        chainFillCardMeta(refs.meta, node);
        var busy = info.state === "testing";
        if (refs.btnTest) refs.btnTest.disabled = busy || state.chain.testingAll;
        if (refs.btnDel) refs.btnDel.disabled = busy;
        if (refs.root) {
            var index = chainIndexOfNodeId(node.id);
            refs.root.setAttribute("aria-label", chainCardAria(node, index));
        }
    }

    function updateChainSummary(extra) {
        if (!chainEl.summary) return;
        var nodes = state.chain.nodes;
        var total = nodes.length;
        var removedCount = Array.isArray(state.chain.removed) ? state.chain.removed.length : 0;
        if (!total && !removedCount) {
            // 空态由 #chain-empty 承载（图标 + 标题 + 描述），摘要整行隐藏以避免两句同义文案叠加
            if (chainEl.meta) chainEl.meta.hidden = true;
            chainEl.summary.hidden = true;
            chainEl.summary.textContent = "尚未添加链式落地节点";
            return;
        }
        if (chainEl.meta) chainEl.meta.hidden = false;
        chainEl.summary.hidden = false;
        var tested = 0;
        var ok = 0;
        for (var i = 0; i < total; i += 1) {
            var st = nodes[i] && nodes[i].id ? state.chain.statuses[nodes[i].id] : null;
            if (st && (st.state === "ok" || st.state === "fail")) {
                tested += 1;
                if (st.state === "ok") ok += 1;
            }
        }
        var text = total > 0 ? "已添加 " + total + " 个链式落地节点" : "暂无在位链式节点";
        if (extra) text += " · " + extra;
        else if (tested > 0) text += " · 可用 " + ok + "/" + tested;
        if (removedCount > 0) text += " · 已删除 " + removedCount + " 个待撤回";
        chainEl.summary.textContent = text;
    }

    /* ---------- 拖拽排序（Pointer Events：长按提起 / 鼠标位移 / 键盘 / FLIP / 落位槽 / HUD） ---------- */

    /** 事件目标是否落在按钮 / 链接 / 表单控件上（这些位置按下时不允许起拖）。 */
    function chainIsControlTarget(target) {
        if (!target) return false;
        if (typeof target.closest === "function") {
            return !!target.closest("button, a, input, select, textarea, label");
        }
        return false;
    }

    /** 拖拽手柄：sprite 图标 i-grip（6 点，颜色继承 currentColor）。 */
    function chainDragHandle() {
        var wrap = document.createElement("span");
        wrap.className = "chain-drag";
        wrap.setAttribute("aria-hidden", "true");
        wrap.setAttribute("title", "按住拖动调整顺序");
        var svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        var use = document.createElementNS(SVG_NS, "use");
        use.setAttribute("href", "#i-grip");
        svg.appendChild(use);
        wrap.appendChild(svg);
        return wrap;
    }

    /** 节点在 state.chain.nodes 中的下标；找不到返回 -1。 */
    function chainIndexOfNodeId(id) {
        var nodes = Array.isArray(state.chain.nodes) ? state.chain.nodes : [];
        for (var i = 0; i < nodes.length; i += 1) {
            if (nodes[i] && nodes[i].id === id) return i;
        }
        return -1;
    }

    /** 按 data-chain-id 找卡片元素。 */
    function chainCardElById(id) {
        if (!chainEl.list || !id || typeof chainEl.list.querySelector !== "function") return null;
        var safe = String(id).replace(/["\\]/g, "");
        return chainEl.list.querySelector('.chain-card[data-chain-id="' + safe + '"]');
    }

    /** 列表里当前可见的卡片（排除被拖走的隐藏卡片与落位槽）。 */
    function chainVisibleCards() {
        var out = [];
        if (!chainEl.list) return out;
        var kids = chainEl.list.children || [];
        for (var i = 0; i < kids.length; i += 1) {
            var node = kids[i];
            if (!node || node.hidden) continue;
            var isCard = node.classList && typeof node.classList.contains === "function"
                ? node.classList.contains("chain-card")
                : String(node.className || "").indexOf("chain-card") >= 0;
            if (!isCard) continue;
            /* 已删除待撤回的灰卡不参与拖拽 / 落位计算 / FLIP */
            if (node.classList && typeof node.classList.contains === "function" && node.classList.contains("is-removed")) continue;
            if (typeof node.getAttribute !== "function" || !node.getAttribute("data-chain-id")) continue;
            out.push(node);
        }
        return out;
    }

    /**
     * 布局坐标（视口坐标系）：offsetLeft/offsetTop 不含 CSS transform，
     * 避免 FLIP 动画进行中读到「动画中间位置」而误判落点。
     */
    function chainLayoutRect(el) {
        if (!el || !chainEl.list) return null;
        var baseLeft = 0;
        var baseTop = 0;
        try {
            var lr = typeof chainEl.list.getBoundingClientRect === "function" ? chainEl.list.getBoundingClientRect() : null;
            if (lr) {
                baseLeft = Number(lr.left) || 0;
                baseTop = Number(lr.top) || 0;
            }
        } catch (e) {
            baseLeft = 0;
            baseTop = 0;
        }
        var left = baseLeft + (Number(el.offsetLeft) || 0);
        var top = baseTop + (Number(el.offsetTop) || 0);
        var width = Number(el.offsetWidth) || 0;
        var height = Number(el.offsetHeight) || 0;
        return { left: left, top: top, width: width, height: height, right: left + width, bottom: top + height };
    }

    function chainCaptureRects() {
        var map = {};
        var cards = chainVisibleCards();
        for (var i = 0; i < cards.length; i += 1) {
            var id = cards[i].getAttribute("data-chain-id");
            if (!id) continue;
            map[id] = chainLayoutRect(cards[i]);
        }
        return map;
    }

    /** FLIP 让位动画：位移差用 transform 补间，200ms cubic-bezier(.2,.8,.2,1)。 */
    function chainPlayFlip(first) {
        if (!first || chainReduceMotion()) return;
        var cards = chainVisibleCards();
        for (var i = 0; i < cards.length; i += 1) {
            var el = cards[i];
            var prev = first[el.getAttribute("data-chain-id")];
            if (!prev) continue;
            var now = chainLayoutRect(el);
            if (!now) continue;
            var dx = Math.round(prev.left - now.left);
            var dy = Math.round(prev.top - now.top);
            if (!dx && !dy) continue;
            if (typeof el.animate === "function") {
                try {
                    el.animate(
                        [{ transform: "translate(" + dx + "px," + dy + "px)" }, { transform: "translate(0,0)" }],
                        { duration: CHAIN_FLIP_MS, easing: "cubic-bezier(.2,.8,.2,1)" }
                    );
                } catch (e) {
                    /* 动画不可用：直接落在新位置 */
                }
            }
        }
    }

    /** 列表网格列数（桩环境 / 取值失败一律按单列处理）。 */
    function chainGridCols() {
        try {
            if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return 1;
            var gtc = window.getComputedStyle(chainEl.list).gridTemplateColumns || "";
            var parts = String(gtc).split(" ").filter(function (t) { return t && t !== "none"; });
            return Math.max(1, parts.length);
        } catch (e) {
            return 1;
        }
    }

    function chainSlotIndexOf(items, id) {
        for (var i = 0; i < items.length; i += 1) {
            if (items[i].id === id) return i;
        }
        return 0;
    }

    /**
     * 按指针位置算落位槽下标（其余卡片序列中的插入位置）。
     * 行优先分组：单列按纵向中线（上半插前 / 下半插后）；多列行内按横向中线。
     * @param {number} x 视口坐标 X
     * @param {number} y 视口坐标 Y
     * @returns {number} 插入下标
     */
    function chainComputeSlot(x, y) {
        var cards = chainVisibleCards();
        if (!cards.length) return 0;
        var items = [];
        for (var c = 0; c < cards.length; c += 1) {
            var rect = chainLayoutRect(cards[c]);
            if (!rect) continue;
            items.push({ id: cards[c].getAttribute("data-chain-id"), r: rect });
        }
        if (!items.length) return 0;
        var rows = [];
        for (var i = 0; i < items.length; i += 1) {
            var it = items[i];
            var tol = Math.min(24, it.r.height * 0.4);
            var row = null;
            for (var k = 0; k < rows.length; k += 1) {
                if (Math.abs(rows[k].top - it.r.top) < tol) {
                    row = rows[k];
                    break;
                }
            }
            if (!row) {
                row = { top: it.r.top, bottom: it.r.bottom, items: [] };
                rows.push(row);
            }
            row.top = Math.min(row.top, it.r.top);
            row.bottom = Math.max(row.bottom, it.r.bottom);
            row.items.push(it);
        }
        rows.sort(function (a, b) { return a.top - b.top; });
        for (var g = 0; g < rows.length; g += 1) {
            rows[g].items.sort(function (a, b) { return a.r.left - b.r.left; });
        }
        var firstRow = rows[0];
        var lastRow = rows[rows.length - 1];
        if (y < firstRow.top - 6) return 0;
        if (y > lastRow.bottom + 6) return items.length;
        var targetRow = null;
        for (var t = 0; t < rows.length; t += 1) {
            if (y >= rows[t].top && y <= rows[t].bottom) {
                targetRow = rows[t];
                break;
            }
        }
        if (!targetRow) {
            var best = rows[0];
            var bestDist = Infinity;
            for (var b = 0; b < rows.length; b += 1) {
                var dist = y < rows[b].top ? rows[b].top - y : (y > rows[b].bottom ? y - rows[b].bottom : 0);
                if (dist < bestDist) {
                    bestDist = dist;
                    best = rows[b];
                }
            }
            targetRow = best;
        }
        if (chainGridCols() === 1) {
            var only = targetRow.items[0];
            if (!only) return 0;
            var onlyIdx = chainSlotIndexOf(items, only.id);
            return y < only.r.top + only.r.height / 2 ? onlyIdx : onlyIdx + 1;
        }
        for (var m = 0; m < targetRow.items.length; m += 1) {
            var cur = targetRow.items[m];
            if (x < cur.r.left + cur.r.width / 2) return chainSlotIndexOf(items, cur.id);
        }
        var lastItem = targetRow.items[targetRow.items.length - 1];
        if (!lastItem) return items.length;
        return chainSlotIndexOf(items, lastItem.id) + 1;
    }

    /** 落位槽内容：键盘模式「原位 / 移到 第 N 位 ↑ ↓」，鼠标触屏「放到这里 第 N 位 / 原位 · 松开放回此处」。 */
    function chainFillSlot(slotEl) {
        var d = chainDragState;
        if (!slotEl || !d) return;
        slotEl.textContent = "";
        var isHome = d.slot === d.fromIndex;
        var posLabel = "第 " + (d.slot + 1) + " 位";
        if (d.mode === "keyboard") {
            slotEl.className = "drop-slot" + (isHome ? " is-home" : "");
            var kLabel = document.createElement("span");
            kLabel.className = "slot-label";
            kLabel.textContent = isHome ? "原位" : "移到";
            slotEl.appendChild(kLabel);
            if (!isHome) {
                var kPos = document.createElement("b");
                kPos.textContent = posLabel;
                slotEl.appendChild(kPos);
            }
            var keys = document.createElement("span");
            keys.className = "slot-keys";
            var up = document.createElement("kbd");
            up.textContent = "↑";
            var down = document.createElement("kbd");
            down.textContent = "↓";
            keys.appendChild(up);
            keys.appendChild(down);
            slotEl.appendChild(keys);
            return;
        }
        if (isHome) {
            slotEl.className = "drop-slot is-home";
            var homeLabel = document.createElement("span");
            homeLabel.className = "slot-label";
            homeLabel.textContent = "原位 · 松开放回此处";
            slotEl.appendChild(homeLabel);
            return;
        }
        slotEl.className = "drop-slot";
        slotEl.appendChild(chainIcon("i-drop"));
        var label = document.createElement("span");
        label.className = "slot-label";
        label.textContent = "放到这里";
        slotEl.appendChild(label);
        var pos = document.createElement("b");
        pos.textContent = posLabel;
        slotEl.appendChild(pos);
    }

    /** 把落位槽插到列表网格里对应位置（被拖卡片此时已隐藏，槽位即预览位次）。 */
    function chainPositionSlot() {
        var d = chainDragState;
        if (!d || !d.slotEl || !chainEl.list) return;
        var others = chainVisibleCards();
        var ref = d.slot >= 0 && d.slot < others.length ? others[d.slot] : null;
        if (ref && ref.parentNode === chainEl.list && typeof chainEl.list.insertBefore === "function") {
            chainEl.list.insertBefore(d.slotEl, ref);
        } else {
            chainEl.list.appendChild(d.slotEl);
        }
    }

    function chainCreateSlot() {
        var d = chainDragState;
        if (!d) return;
        if (!d.slotEl) {
            d.slotEl = document.createElement("div");
            d.slotEl.className = "drop-slot";
            d.slotEl.setAttribute("aria-hidden", "true");
        }
        chainFillSlot(d.slotEl);
        chainPositionSlot();
    }

    /** 切换落位槽：记录旧布局 → 换位 → FLIP 让位 → 更新 HUD / 播报。 */
    function chainApplySlot(slot) {
        var d = chainDragState;
        if (!d) return;
        var count = Array.isArray(state.chain.nodes) ? state.chain.nodes.length : 1;
        var max = Math.max(0, count - 1);
        var next = Math.max(0, Math.min(max, Number(slot) || 0));
        if (next === d.slot) return;
        var first = chainCaptureRects();
        d.slot = next;
        chainFillSlot(d.slotEl);
        chainPositionSlot();
        chainPlayFlip(first);
        chainUpdateHud();
        chainAnnounce("第 " + (next + 1) + " 位" + (next === d.fromIndex ? "，原位" : ""));
    }

    function chainUpdateSlotFromPointer(x, y) {
        if (!chainDragState) return;
        chainApplySlot(chainComputeSlot(x, y));
    }

    /** 浮卡跟随指针 / 手指（触屏时卡片底边在触点上方 28px）。 */
    function chainMoveGhost(x, y) {
        var d = chainDragState;
        if (!d || !d.ghost) return;
        var gx = x - d.ox;
        var gy = y - d.oy;
        try {
            d.ghost.style.transform = "translate3d(" + gx + "px," + gy + "px,0) rotate(1.2deg) scale(1.02)";
        } catch (e) {
            /* 忽略 */
        }
    }

    /* ---------- 环境能力（桩 / 老浏览器一律降级，不抛错） ---------- */

    function chainRequestFrame(fn) {
        try {
            if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
                return window.requestAnimationFrame(fn);
            }
        } catch (e) {
            /* 忽略 */
        }
        return 0;
    }

    function chainCancelFrame(handle) {
        try {
            if (handle && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
                window.cancelAnimationFrame(handle);
            }
        } catch (e) {
            /* 忽略 */
        }
    }

    function chainReduceMotion() {
        try {
            return !!(typeof window !== "undefined" && typeof window.matchMedia === "function"
                && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
        } catch (e) {
            return false;
        }
    }

    function chainVibrate(ms) {
        try {
            if (typeof navigator !== "undefined" && navigator && typeof navigator.vibrate === "function") {
                navigator.vibrate(ms);
            }
        } catch (e) {
            /* 不支持震动的环境 */
        }
    }

    function chainSetRootVar(name, value) {
        try {
            var root = document.documentElement;
            if (root && root.style && typeof root.style.setProperty === "function") root.style.setProperty(name, value);
        } catch (e) {
            /* 忽略 */
        }
    }

    function chainClearRootVar(name) {
        try {
            var root = document.documentElement;
            if (root && root.style && typeof root.style.removeProperty === "function") root.style.removeProperty(name);
        } catch (e) {
            /* 忽略 */
        }
    }

    /** 贴边自动滚动：距视口上下边 76px 内每帧最多滚 16px，并重算落点。 */
    function chainAutoScrollTick() {
        var d = chainDragState;
        if (!d || d.mode === "keyboard") {
            chainAutoScrollRaf = 0;
            return;
        }
        var y = d.lastY;
        var h = Number(window.innerHeight) || 0;
        var dy = 0;
        if (y < CHAIN_AUTOSCROLL_EDGE) {
            dy = -Math.min(CHAIN_AUTOSCROLL_STEP, Math.ceil((CHAIN_AUTOSCROLL_EDGE - y) / 5) + 2);
        } else if (h > 0 && y > h - CHAIN_AUTOSCROLL_EDGE) {
            dy = Math.min(CHAIN_AUTOSCROLL_STEP, Math.ceil((y - (h - CHAIN_AUTOSCROLL_EDGE)) / 5) + 2);
        }
        if (dy && typeof window.scrollBy === "function") {
            try {
                window.scrollBy(0, dy);
            } catch (e) {
                /* 忽略 */
            }
            chainUpdateSlotFromPointer(d.lastX, d.lastY);
        }
        chainAutoScrollRaf = chainRequestFrame(chainAutoScrollTick);
    }

    function chainStartAutoScroll() {
        if (!chainAutoScrollRaf && chainDragState && chainDragState.mode !== "keyboard") {
            chainAutoScrollRaf = chainRequestFrame(chainAutoScrollTick);
        }
    }

    function chainStopAutoScroll() {
        if (chainAutoScrollRaf) {
            chainCancelFrame(chainAutoScrollRaf);
            chainAutoScrollRaf = 0;
        }
    }

    /* ---------- 读屏播报 / 排序 HUD ---------- */

    function chainAnnounce(text) {
        if (!chainEl.srLive) return;
        if (chainAnnounceTimer) window.clearTimeout(chainAnnounceTimer);
        chainAnnounceTimer = window.setTimeout(function () {
            if (!chainEl.srLive) return;
            chainEl.srLive.textContent = "";
            chainEl.srLive.textContent = String(text == null ? "" : text);
        }, 30);
    }

    function chainKeycap(text) {
        var k = document.createElement("kbd");
        k.textContent = String(text == null ? "" : text);
        return k;
    }

    function chainKeycapIcon(iconId) {
        var k = document.createElement("kbd");
        k.appendChild(chainIcon(iconId));
        return k;
    }

    function chainTextNode(text) {
        var span = document.createElement("span");
        span.textContent = String(text == null ? "" : text);
        return span;
    }

    /** 排序 HUD：拖动图标 + 节点名 + 位次 pill + 操作提示（按输入方式切换）。 */
    function chainUpdateHud() {
        var hud = chainEl.sortHud;
        var d = chainDragState;
        if (!hud) return;
        if (!d) {
            if (hud.classList) hud.classList.remove("is-on");
            return;
        }
        var moved = findChainNodeById(d.id);
        var isHome = d.slot === d.fromIndex;
        if (chainEl.hudName) chainEl.hudName.textContent = "「" + (moved && moved.name ? moved.name : "") + "」";
        if (chainEl.hudPos) {
            chainEl.hudPos.textContent = "第 " + (d.slot + 1) + " 位" + (isHome ? " · 原位" : "");
            if (chainEl.hudPos.classList) chainEl.hudPos.classList.toggle("is-home", isHome);
        }
        if (chainEl.hudHint) {
            chainEl.hudHint.textContent = "";
            if (d.mode === "keyboard") {
                chainEl.hudHint.appendChild(chainKeycapIcon("i-arrow-up"));
                chainEl.hudHint.appendChild(chainKeycapIcon("i-arrow-down"));
                chainEl.hudHint.appendChild(chainTextNode("移动"));
                chainEl.hudHint.appendChild(chainKeycap("Enter"));
                chainEl.hudHint.appendChild(chainTextNode("确认"));
                chainEl.hudHint.appendChild(chainKeycap("Esc"));
                chainEl.hudHint.appendChild(chainTextNode("取消"));
            } else if (d.mode === "touch" || d.mode === "long") {
                chainEl.hudHint.appendChild(chainTextNode("松手放置"));
            } else {
                chainEl.hudHint.appendChild(chainTextNode("松手放置 ·"));
                chainEl.hudHint.appendChild(chainKeycap("Esc"));
                chainEl.hudHint.appendChild(chainTextNode("取消"));
            }
        }
        if (hud.classList) hud.classList.add("is-on");
    }

    /* ---------- 按压态 / 起拖 / 结束 ---------- */

    /** 是否允许对某节点起拖（测试中 / 全部测试 / 保存顺序中一律禁止）。 */
    function chainCanStartSort(node) {
        if (!state.chain.enabled) return false;
        if (state.chain.testingAll || state.chain.reordering) return false;
        if (node && node.id) {
            var st = state.chain.statuses[node.id];
            if (st && st.state === "testing") return false;
        }
        return true;
    }

    function chainCancelPress() {
        var p = chainPress;
        if (!p) return;
        if (p.timer) window.clearTimeout(p.timer);
        if (p.card && p.card.classList) p.card.classList.remove("is-pressing");
        chainPress = null;
    }

    /** 列表 pointerdown：卡片非按钮区按下 → 进入按压态（触屏 / 鼠标都支持长按提起）。 */
    function chainOnPointerDown(ev) {
        if (!ev || chainDragState || chainPress) return;
        if (!state.chain.enabled) return;
        if (ev.pointerType === "mouse" && typeof ev.button === "number" && ev.button !== 0) return;
        var t = ev.target;
        if (!t || typeof t.closest !== "function") return;
        if (chainIsControlTarget(t)) return;
        var card = t.closest(".chain-card");
        if (!card) return;
        if (chainEl.list && typeof chainEl.list.contains === "function" && !chainEl.list.contains(card)) return;
        if (card.classList && typeof card.classList.contains === "function" && card.classList.contains("is-removed")) return;
        chainClearDeleteConfirm();
        var id = card.getAttribute("data-chain-id");
        var node = findChainNodeById(id);
        if (!node) return;
        if (!chainCanStartSort(node)) return;
        var isTouch = ev.pointerType === "touch" || ev.pointerType === "pen";
        chainPress = {
            pointerId: ev.pointerId,
            id: id,
            mode: isTouch ? "touch" : "mouse",
            x0: Number(ev.clientX) || 0,
            y0: Number(ev.clientY) || 0,
            card: card,
            timer: 0
        };
        if (card.classList) card.classList.add("is-pressing");
        var pressRef = chainPress;
        try {
            pressRef.timer = window.setTimeout(function () {
                if (chainPress === pressRef) {
                    chainStartDragFromPress(pressRef.x0, pressRef.y0, pressRef.mode === "touch" ? "touch" : "long");
                }
            }, CHAIN_HOLD_MS);
        } catch (e) {
            pressRef.timer = 0;
        }
    }

    /**
     * 从按压态进入拖拽：造浮卡 + 落位槽、隐藏被拖卡片、FLIP 让位、露出 HUD。
     * @param {number} x 起拖点 X（指针 / 触点）
     * @param {number} y 起拖点 Y
     * @param {"mouse"|"touch"|"long"} dragMode 触发方式
     */
    function chainStartDragFromPress(x, y, dragMode) {
        var p = chainPress;
        if (!p || chainDragState) return;
        var fromIndex = chainIndexOfNodeId(p.id);
        if (fromIndex < 0) {
            chainCancelPress();
            return;
        }
        if (p.timer) {
            try { window.clearTimeout(p.timer); } catch (e) { /* 忽略 */ }
            p.timer = 0;
        }
        chainPress = null;
        var card = chainCardElById(p.id) || p.card;
        if (card && card.classList) card.classList.remove("is-pressing");
        var layoutW = card && isFinite(Number(card.offsetWidth)) ? Number(card.offsetWidth) : 0;
        var layoutH = card && isFinite(Number(card.offsetHeight)) ? Number(card.offsetHeight) : 0;
        var rect = null;
        try {
            rect = card && typeof card.getBoundingClientRect === "function" ? card.getBoundingClientRect() : null;
        } catch (e) {
            rect = null;
        }
        var ghost = null;
        var ox = layoutW / 2;
        var oy = layoutH / 2;
        if (dragMode === "touch" || dragMode === "long") {
            /* 卡片悬在触点上方 28px、水平居中，避免手指遮挡 */
            ox = layoutW / 2;
            oy = layoutH + CHAIN_GHOST_OFFSET;
        } else if (rect) {
            ox = x - (Number(rect.left) || 0);
            oy = y - (Number(rect.top) || 0);
        }
        if (card && typeof card.cloneNode === "function") {
            try {
                ghost = card.cloneNode(true);
                if (ghost.classList) {
                    ghost.classList.remove("is-pressing");
                    ghost.classList.remove("is-just-moved");
                    ghost.classList.add("drag-ghost");
                }
                ghost.removeAttribute("tabindex");
                /* 浮卡是克隆体：去掉 data-chain-id，避免被列表查询 / 测试选择器误认成卡片 */
                ghost.removeAttribute("data-chain-id");
                ghost.setAttribute("data-chain-ghost", "true");
                ghost.setAttribute("aria-hidden", "true");
                ghost.style.width = layoutW + "px";
                ghost.style.height = layoutH + "px";
                var ghostBtns = typeof ghost.querySelectorAll === "function" ? ghost.querySelectorAll("button") : [];
                for (var b = 0; b < ghostBtns.length; b += 1) ghostBtns[b].tabIndex = -1;
                ghost.style.transform = "translate3d(" + (x - ox) + "px," + (y - oy) + "px,0) rotate(0deg) scale(0.98)";
                if (document.body && document.body.appendChild) document.body.appendChild(ghost);
            } catch (e) {
                ghost = null;
            }
        }
        /* 落位槽与「被拖卡片」等高：原位槽接替卡片时不引起下方卡片跳动 */
        chainSetRootVar("--slot-h", layoutH + "px");
        chainDragState = {
            id: p.id,
            fromIndex: fromIndex,
            slot: fromIndex,
            mode: dragMode,
            pointerId: p.pointerId,
            ghost: ghost,
            ox: ox,
            oy: oy,
            lastX: x,
            lastY: y,
            card: card,
            slotEl: null
        };
        if (document.body && document.body.classList) document.body.classList.add("is-sorting");
        var first = chainCaptureRects();
        if (card) card.hidden = true;
        chainCreateSlot();
        chainPlayFlip(first);
        chainUpdateHud();
        if (dragMode === "touch" || dragMode === "long") chainVibrate(12);
        /* 提起动画：下一帧把浮卡摆到倾斜 1.2° / 放大 1.02 的「提起」姿态 */
        var dragRef = chainDragState;
        chainRequestFrame(function () {
            if (chainDragState === dragRef) chainMoveGhost(x, y);
        });
        chainStartAutoScroll();
        var movedNode = findChainNodeById(p.id);
        chainAnnounce("已提起「" + (movedNode && movedNode.name ? movedNode.name : "") + "」，第 "
            + (fromIndex + 1) + " 位。松手放置，Esc 取消");
    }

    /** 键盘提起（卡片聚焦后 Space / Enter）：不造浮卡，只出落位槽 + HUD。 */
    function chainStartKeyboardDrag(id, index) {
        if (chainDragState || chainPress) return;
        var node = findChainNodeById(id);
        if (!node) return;
        chainClearDeleteConfirm();
        var card = chainCardElById(id);
        var h = card && isFinite(Number(card.offsetHeight)) ? Number(card.offsetHeight) : 0;
        chainSetRootVar("--slot-h", h + "px");
        chainDragState = {
            id: id,
            fromIndex: index,
            slot: index,
            mode: "keyboard",
            pointerId: -1,
            ghost: null,
            ox: 0,
            oy: 0,
            lastX: 0,
            lastY: 0,
            card: card,
            slotEl: null
        };
        if (document.body && document.body.classList) document.body.classList.add("is-sorting");
        var first = chainCaptureRects();
        if (card) card.hidden = true;
        chainCreateSlot();
        chainPlayFlip(first);
        chainUpdateHud();
        chainAnnounce("已提起「" + node.name + "」，第 " + (index + 1) + " 位。方向键移动，回车确认，Esc 取消");
    }

    function chainKeyboardMove(delta) {
        var d = chainDragState;
        if (!d) return;
        var maxSlot = Math.max(0, (Array.isArray(state.chain.nodes) ? state.chain.nodes.length : 1) - 1);
        var next = Math.max(0, Math.min(maxSlot, d.slot + delta));
        if (next === d.slot) return;
        chainApplySlot(next);
        chainAnnounce("第 " + (next + 1) + " 位" + (next === d.fromIndex ? "，原位" : ""));
    }

    /**
     * 结束拖拽：清理浮卡 / 落位槽 / 状态类；有变化才提交保存，否则无变更。
     * @param {boolean} commit 是否提交新顺序（Esc / pointercancel 传 false）
     */
    function chainFinishDrag(commit) {
        var d = chainDragState;
        if (!d) return;
        chainDragState = null;
        if (d.ghost) {
            var ghost = d.ghost;
            try {
                ghost.style.transition = "opacity .16s ease, transform .16s ease";
                ghost.style.opacity = "0";
                if (d.mode === "touch" || d.mode === "long") {
                    ghost.style.transform = "translate3d(" + (d.lastX - d.ox) + "px," + (d.lastY - d.oy + 10) + "px,0) rotate(0deg) scale(0.94)";
                }
                window.setTimeout(function () {
                    if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
                }, 180);
            } catch (e) {
                if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
            }
        }
        if (d.slotEl && d.slotEl.parentNode) d.slotEl.parentNode.removeChild(d.slotEl);
        if (d.card) d.card.hidden = false;
        if (document.body && document.body.classList) document.body.classList.remove("is-sorting");
        chainClearRootVar("--slot-h");
        chainStopAutoScroll();
        chainUpdateHud();

        var prevNodes = Array.isArray(state.chain.nodes) ? state.chain.nodes.slice() : [];
        var moved = findChainNodeById(d.id);
        var others = [];
        for (var i = 0; i < prevNodes.length; i += 1) {
            if (prevNodes[i] && prevNodes[i].id && prevNodes[i].id !== d.id) others.push(prevNodes[i]);
        }
        var slot = Math.max(0, Math.min(Number(d.slot) || 0, others.length));
        var changed = !!(commit && moved && slot !== d.fromIndex);
        if (changed) {
            var nextNodes = others.slice();
            nextNodes.splice(slot, 0, moved);
            var pendingCommit = chainCommitOrder(prevNodes, nextNodes, moved.id);
            if (d.mode === "keyboard" && pendingCommit && typeof pendingCommit.then === "function") {
                /* 保存成功后列表会重渲染：等它落定再把焦点还给该卡片 */
                pendingCommit.then(function () {
                    chainFocusCard(d.id);
                }, function () {
                    chainFocusCard(d.id);
                });
                return;
            }
        }
        if (d.mode === "keyboard") chainFocusCard(d.id);
    }

    /** 键盘排序结束后把焦点还给指定卡片。 */
    function chainFocusCard(id) {
        var el = chainCardElById(id);
        if (!el || typeof el.focus !== "function") return;
        try {
            el.focus({ preventScroll: true });
        } catch (e) {
            try { el.focus(); } catch (e2) { /* 忽略 */ }
        }
    }

    /** 窗口 pointermove：按压态阈值判定（触屏位移 > 10px 取消 / 鼠标位移 > 5px 立即起拖）。 */
    function chainOnPointerMove(ev) {
        if (!ev) return;
        if (chainPress && ev.pointerId === chainPress.pointerId) {
            var p = chainPress;
            var dx = (Number(ev.clientX) || 0) - p.x0;
            var dy = (Number(ev.clientY) || 0) - p.y0;
            var dist = Math.sqrt(dx * dx + dy * dy);
            if (p.mode === "touch") {
                if (dist > CHAIN_TOUCH_SLOP) chainCancelPress();
            } else if (dist > CHAIN_MOUSE_SLOP) {
                chainStartDragFromPress(Number(ev.clientX) || 0, Number(ev.clientY) || 0, "mouse");
            }
            return;
        }
        var d = chainDragState;
        if (d && d.mode !== "keyboard" && ev.pointerId === d.pointerId) {
            d.lastX = Number(ev.clientX) || 0;
            d.lastY = Number(ev.clientY) || 0;
            chainMoveGhost(d.lastX, d.lastY);
            chainUpdateSlotFromPointer(d.lastX, d.lastY);
        }
    }

    function chainOnPointerUp(ev) {
        if (!ev) return;
        if (chainPress && ev.pointerId === chainPress.pointerId) {
            chainCancelPress();
            return;
        }
        var d = chainDragState;
        if (d && d.mode !== "keyboard" && ev.pointerId === d.pointerId) chainFinishDrag(true);
    }

    function chainOnPointerCancel(ev) {
        if (!ev) return;
        if (chainPress && ev.pointerId === chainPress.pointerId) {
            chainCancelPress();
            return;
        }
        var d = chainDragState;
        if (d && d.mode !== "keyboard" && ev.pointerId === d.pointerId) chainFinishDrag(false);
    }

    /** 触屏拖拽激活期间阻止页面滚动。 */
    function chainOnTouchMove(ev) {
        var d = chainDragState;
        if (d && (d.mode === "touch" || d.mode === "long") && ev && typeof ev.preventDefault === "function") {
            ev.preventDefault();
        }
    }

    /** 卡片区一律屏蔽系统右键 / 长按菜单（避免与长按提起冲突）。 */
    function chainOnContextMenu(ev) {
        if (!ev) return;
        var t = ev.target;
        if (t && typeof t.closest === "function" && t.closest(".chain-card") && typeof ev.preventDefault === "function") {
            ev.preventDefault();
        }
    }

    /** 列表 keydown：卡片聚焦后 Space / Enter 提起（阻止冒泡，避免被同一事件立即确认）。 */
    function chainOnListKeydown(ev) {
        if (!ev || chainDragState || chainPress) return;
        if (ev.key !== " " && ev.key !== "Enter" && ev.key !== "Spacebar") return;
        var t = ev.target;
        if (!t || typeof t.closest !== "function") return;
        if (chainIsControlTarget(t)) return;
        var card = t.closest(".chain-card");
        if (!card) return;
        var id = card.getAttribute("data-chain-id");
        var index = chainIndexOfNodeId(id);
        if (index < 0) return;
        var node = state.chain.nodes[index];
        if (!chainCanStartSort(node)) return;
        if (typeof ev.preventDefault === "function") ev.preventDefault();
        if (typeof ev.stopPropagation === "function") ev.stopPropagation();
        chainStartKeyboardDrag(id, index);
    }

    /** 全局 keydown：拖拽中的方向键 / 确认 / 取消；按压态 Esc 取消。 */
    function chainOnKeydown(ev) {
        if (!ev) return;
        var d = chainDragState;
        if (!d) {
            if (chainPress && (ev.key === "Escape" || ev.keyCode === 27)) chainCancelPress();
            else if (state.chain.confirmDeleteId && (ev.key === "Escape" || ev.keyCode === 27)) chainClearDeleteConfirm();
            return;
        }
        if (d.mode === "keyboard") {
            if (ev.key === "ArrowUp" || ev.key === "ArrowLeft") {
                if (typeof ev.preventDefault === "function") ev.preventDefault();
                chainKeyboardMove(-1);
            } else if (ev.key === "ArrowDown" || ev.key === "ArrowRight") {
                if (typeof ev.preventDefault === "function") ev.preventDefault();
                chainKeyboardMove(1);
            } else if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
                if (typeof ev.preventDefault === "function") ev.preventDefault();
                chainFinishDrag(true);
            } else if (ev.key === "Escape" || ev.keyCode === 27) {
                if (typeof ev.preventDefault === "function") ev.preventDefault();
                chainFinishDrag(false);
            }
            return;
        }
        if (ev.key === "Escape" || ev.keyCode === 27) {
            if (typeof ev.preventDefault === "function") ev.preventDefault();
            chainFinishDrag(false);
        }
    }

    /**
     * 乐观更新界面顺序并 PATCH /api/chain 保存完整 id 顺序；失败回滚旧顺序并提示。
     * 成功时弹带「撤销」的 toast（撤销 = 把旧顺序重新提交保存）。
     * @param {object[]} prevNodes 拖拽前顺序
     * @param {object[]} nextNodes 新顺序
     * @param {string} [movedId] 被移动的节点 id（用于 toast 与落点脉冲；撤销时留空）
     * @returns {Promise<boolean>} 是否保存成功
     */
    async function chainCommitOrder(prevNodes, nextNodes, movedId) {
        if (!state.chain.enabled) return false;
        if (state.chain.testingAll || state.chain.reordering) return false;
        state.chain.reordering = true;
        state.chain.nodes = nextNodes;
        renderChainList();
        var order = [];
        for (var i = 0; i < nextNodes.length; i += 1) order.push(nextNodes[i].id);
        var r = null;
        var errText = "";
        try {
            r = await api("/api/chain", { method: "PATCH", body: { order: order } });
        } catch (e) {
            errText = chainErrText(e);
        }
        state.chain.reordering = false;
        if (!errText && r && r.ok && r.body && r.body.ok === true) {
            renderChainList();
            log("已保存链式节点顺序", "ok");
            var moved = movedId ? findChainNodeById(movedId) : null;
            var pos = movedId ? chainIndexOfNodeId(movedId) : -1;
            if (moved && pos >= 0) {
                var movedEl = chainCardElById(movedId);
                if (movedEl && movedEl.classList && !chainReduceMotion()) movedEl.classList.add("is-just-moved");
                toast("已将「" + moved.name + "」移到第 " + (pos + 1) + " 位 · 节点顺序已保存", "ok", {
                    actionText: "撤销",
                    onAction: function () { chainUndoOrder(nextNodes, prevNodes); },
                    duration: 4200
                });
            } else {
                toast("节点顺序已保存", "ok");
            }
            return true;
        }
        if (!errText) errText = r && r.body && r.body.error ? r.body.error : errOf(r || { status: "?" });
        state.chain.nodes = prevNodes;
        renderChainList();
        log("保存链式节点顺序失败：" + errText, "err");
        toast("保存顺序失败：" + errText, "err");
        return false;
    }

    /** 撤销排序：把旧顺序重新提交保存，成功后再提示「已撤销排序」。 */
    function chainUndoOrder(currentNodes, targetNodes) {
        if (state.chain.testingAll || state.chain.reordering) return;
        var pending = chainCommitOrder(currentNodes, targetNodes, "");
        if (pending && typeof pending.then === "function") {
            pending.then(function (ok) {
                if (ok) toast("已撤销排序", "ok");
            }, function () {
                /* chainCommitOrder 内部已处理失败提示 */
            });
        }
    }

    function buildChainItem(node, displayIndex) {
        var item = document.createElement("article");
        item.className = "chain-card";
        item.setAttribute("data-chain-id", node.id);
        item.setAttribute("role", "listitem");
        item.setAttribute("tabindex", "0");
        item.setAttribute("aria-label", chainCardAria(node, displayIndex));
        item.appendChild(chainDragHandle());

        var tile = document.createElement("span");
        tile.className = "proto-tile";
        var protoText = String(node.protocol || "").toUpperCase();
        tile.textContent = protoText;
        tile.setAttribute("aria-label", "协议 " + protoText);
        item.appendChild(tile);

        var body = document.createElement("div");
        body.className = "chain-card-body";

        var top = document.createElement("div");
        top.className = "chain-card-top";
        var name = document.createElement("span");
        name.className = "chain-name";
        name.textContent = node.name;
        top.appendChild(name);

        var isCm = node.source === "cm";
        var source = document.createElement("span");
        source.className = "tag-src " + (isCm ? "is-cm" : "is-custom");
        source.appendChild(chainIcon(isCm ? "i-pool" : "i-plug"));
        var sourceText = document.createElement("span");
        sourceText.textContent = isCm ? "CM 代理池" : "自定义";
        source.appendChild(sourceText);
        top.appendChild(source);

        if (node.username) {
            /* 账密认证：仅钥匙图标的小方块，语义交给 title / aria-label */
            var authTag = document.createElement("span");
            authTag.className = "tag-src is-auth";
            authTag.setAttribute("title", "已配置账密认证");
            authTag.setAttribute("aria-label", "账密认证");
            authTag.appendChild(chainIcon("i-key"));
            top.appendChild(authTag);
        }
        body.appendChild(top);

        var meta = document.createElement("div");
        meta.className = "chain-card-meta";
        body.appendChild(meta);
        item.appendChild(body);

        var side = document.createElement("div");
        side.className = "chain-side";

        var status = document.createElement("span");
        status.className = "chip chain-status is-muted";
        var dot = document.createElement("span");
        dot.className = "chip-dot";
        dot.setAttribute("aria-hidden", "true");
        status.appendChild(dot);
        var statusText = document.createElement("span");
        statusText.className = "chain-status-text";
        status.appendChild(statusText);
        side.appendChild(status);

        var btnTest = document.createElement("button");
        btnTest.type = "button";
        btnTest.className = "mini-btn";
        btnTest.setAttribute("aria-label", "测试 " + String(node.name || ""));
        btnTest.appendChild(chainIcon("i-refresh"));
        var btnTestText = document.createElement("span");
        btnTestText.textContent = "测试";
        btnTest.appendChild(btnTestText);
        btnTest.addEventListener("click", runSafely(function () {
            chainClearDeleteConfirm();
            return testChainNode(node, true);
        }));
        side.appendChild(btnTest);

        var btnDel = document.createElement("button");
        btnDel.type = "button";
        btnDel.className = "mini-btn is-danger";
        btnDel.setAttribute("aria-label", "删除 " + String(node.name || ""));
        btnDel.appendChild(chainIcon("i-trash"));
        var btnDelText = document.createElement("span");
        btnDelText.textContent = "删除";
        btnDel.appendChild(btnDelText);
        btnDel.addEventListener("click", runSafely(function () { return chainOnDeleteClick(node); }));
        side.appendChild(btnDel);

        item.appendChild(side);

        state.chain.itemEls[node.id] = {
            root: item,
            status: status,
            statusText: statusText,
            meta: meta,
            btnTest: btnTest,
            btnDel: btnDel
        };
        updateChainItem(node);
        return item;
    }

    function renderChainList() {
        if (!chainEl.list) return;
        chainEl.list.textContent = "";
        state.chain.itemEls = {};
        var nodes = Array.isArray(state.chain.nodes) ? state.chain.nodes : [];
        var removed = Array.isArray(state.chain.removed) ? state.chain.removed : [];
        if (!nodes.length && !removed.length) {
            if (chainEl.empty) chainEl.empty.hidden = false;
            updateChainSummary();
            return;
        }
        if (chainEl.empty) chainEl.empty.hidden = true;
        var displayIndex = 0;
        for (var i = 0; i < nodes.length; i += 1) {
            var node = nodes[i];
            if (!node || !node.id) continue;
            chainEl.list.appendChild(buildChainItem(node, displayIndex));
            displayIndex += 1;
        }
        /* 已删除待撤回的灰卡：按删除前的位置注入（不参与排序 / 不写入 itemEls） */
        chainInjectRemovedCards();
        updateChainSummary();
    }

    /**
     * 读取链式节点列表（仅 enabled 后调用）。回填 5 分钟内有效的本地测试缓存，首次加载自动测试未缓存节点。
     * @returns {Promise<boolean>} 是否成功读到服务端列表（网络异常 / 响应非法 / 未启用时为 false）；
     *                             调用方据此决定提示文案，现有调用点可忽略返回值
     */
    async function loadChainList() {
        if (!state.chain.enabled) return false;
        var r;
        try {
            r = await api("/api/chain");
        } catch (e) {
            log("读取链式节点失败：" + chainErrText(e), "err");
            renderChainList();
            return false;
        }
        if (!r.ok || !r.body || r.body.ok !== true || !Array.isArray(r.body.nodes)) {
            log("读取链式节点失败：" + errOf(r), "err");
            renderChainList();
            return false;
        }
        state.chain.nodes = r.body.nodes;
        var alive = {};
        for (var i = 0; i < state.chain.nodes.length; i += 1) {
            var node = state.chain.nodes[i];
            if (node && node.id) alive[node.id] = true;
        }
        var nextStatuses = {};
        for (var id in state.chain.statuses) {
            if (Object.prototype.hasOwnProperty.call(state.chain.statuses, id) && alive[id]) {
                nextStatuses[id] = state.chain.statuses[id];
            }
        }
        state.chain.statuses = nextStatuses;

        /* 缓存清理：已删除节点的缓存随加载丢弃，过期条目一并丢掉 */
        var cacheMap = chainCacheReadAll();
        var now = Date.now();
        var cacheChanged = false;
        for (var cid in cacheMap) {
            if (!Object.prototype.hasOwnProperty.call(cacheMap, cid)) continue;
            if (!alive[cid] || !chainCacheEntryStatus(cacheMap[cid], now)) {
                delete cacheMap[cid];
                cacheChanged = true;
            }
        }
        if (cacheChanged) chainCacheSaveAll(cacheMap);

        /* 回填缓存：本次会话已有结果（含测试中）的节点保留现状，其余用 5 分钟内有效缓存回填 */
        var pending = [];
        var cachedCount = 0;
        for (var n = 0; n < state.chain.nodes.length; n += 1) {
            var item = state.chain.nodes[n];
            if (!item || !item.id) continue;
            var cur = state.chain.statuses[item.id];
            /* 本次会话已有状态（含测试中）的节点保留现状，不用缓存覆盖 */
            if (cur) continue;
            var cached = chainCacheEntryStatus(cacheMap[item.id], now);
            if (cached) {
                state.chain.statuses[item.id] = cached;
                cachedCount += 1;
                continue;
            }
            pending.push(item);
        }
        renderChainList();

        /* 首次访问自动测试：只在本次页面生命周期的首次加载触发一次（后续增删触发的加载不再自动测） */
        if (!state.chain.autoTested) {
            state.chain.autoTested = true;
            if (pending.length > 0) {
                log("首次访问：自动测试 " + pending.length + " 个链式节点"
                    + (cachedCount > 0 ? "（" + cachedCount + " 个使用 5 分钟内缓存跳过）" : ""), "info");
                runChainTestBatch(pending, { auto: true });
            }
        }
        return true;
    }

    /** 单次重试间隔（毫秒）；定时器不可用时立即继续。 */
    function chainRetryDelay(ms) {
        return new Promise(function (resolve) {
            try {
                window.setTimeout(resolve, ms);
            } catch (e) {
                resolve();
            }
        });
    }

    /**
     * 调用一次 /api/check。
     * 返回 {ok, retry, status}：网络异常 / 5xx / 业务失败（200 且 success:false）可重试；
     * 请求体非法（400）与会话失效（401，api() 已触发跳转）属确定性失败，不再重试。
     */
    async function chainCheckOnce(node) {
        var r = null;
        try {
            r = await api("/api/check", {
                method: "POST",
                body: {
                    protocol: node.protocol,
                    host: node.host,
                    port: node.port,
                    username: node.username || "",
                    password: node.password || ""
                }
            });
        } catch (e) {
            return { ok: false, retry: true, status: { state: "fail", ms: 0, error: chainErrText(e) } };
        }
        if (r && r.ok && r.body && r.body.success === true) {
            return {
                ok: true,
                retry: false,
                status: {
                    state: "ok",
                    ms: Number(r.body.responseTime) || 0,
                    error: "",
                    ip: r.body.ip || "",
                    country: r.body.country || "",
                    countryCode: r.body.countryCode || "",
                    city: r.body.city || ""
                }
            };
        }
        var err = r && r.body && r.body.error ? r.body.error : errOf(r || { status: "?" });
        var deterministic = !!(r && (r.status === 400 || r.status === 401));
        return { ok: false, retry: !deterministic, status: { state: "fail", ms: 0, error: err } };
    }

    /**
     * 单节点测试入口：同一节点已有测试在途时复用同一个 Promise，避免单节点测试与「全部测试」
     * 并发打同一节点，导致后返回的结果覆盖先返回的状态与缓存。
     * @param {object} node 链式节点
     * @param {boolean} notify 是否弹 toast
     * @returns {Promise<boolean>} 是否可用
     */
    function testChainNode(node, notify) {
        if (!node || !node.id) return Promise.resolve(false);
        var running = state.chain.inflight[node.id];
        if (running) return running;
        var task = runChainNodeTest(node, notify);
        var cleanup = function () {
            if (state.chain.inflight[node.id] === task) delete state.chain.inflight[node.id];
        };
        task.then(cleanup, cleanup);
        state.chain.inflight[node.id] = task;
        return task;
    }

    /**
     * 对单个已保存节点做可用性测试：失败最多尝试 CHAIN_TEST_MAX_ATTEMPTS（3）次，
     * 任一次成功即判可用，三次都失败才写入 fail（错误取最后一次失败原因）。
     * 结果（ok / fail）写入 5 分钟 localStorage 缓存；notify=true 时弹 toast。
     * @param {object} node 链式节点
     * @param {boolean} notify 是否弹 toast
     * @returns {Promise<boolean>} 是否可用
     */
    async function runChainNodeTest(node, notify) {
        if (!node || !state.chain.enabled) return false;
        var attempt = 1;
        var last = null;
        var ok = false;
        state.chain.statuses[node.id] = {
            state: "testing", ms: 0, error: "", attempt: attempt, maxAttempts: CHAIN_TEST_MAX_ATTEMPTS
        };
        updateChainItem(node);
        while (attempt <= CHAIN_TEST_MAX_ATTEMPTS) {
            var outcome = await chainCheckOnce(node);
            last = outcome;
            if (outcome.ok) {
                ok = true;
                break;
            }
            if (!outcome.retry) break;
            if (attempt >= CHAIN_TEST_MAX_ATTEMPTS) break;
            if (!findChainNodeById(node.id)) return false;
            attempt += 1;
            /* 测试中状态带上重试次数，让用户感知正在重试（不写入缓存） */
            state.chain.statuses[node.id] = {
                state: "testing", ms: 0, error: "", attempt: attempt, maxAttempts: CHAIN_TEST_MAX_ATTEMPTS
            };
            updateChainItem(node);
            await chainRetryDelay(CHAIN_TEST_RETRY_DELAY);
            if (!findChainNodeById(node.id)) return false;
        }
        if (!findChainNodeById(node.id)) return false;
        var finalStatus = ok && last && last.status
            ? last.status
            : { state: "fail", ms: 0, error: last && last.status && last.status.error ? last.status.error : "验证失败" };
        state.chain.statuses[node.id] = finalStatus;
        chainCacheStoreResult(node.id, finalStatus);
        updateChainItem(node);
        if (!state.chain.testingAll) updateChainSummary();
        if (notify) toast(ok ? "「" + node.name + "」可用" : "「" + node.name + "」不可用", ok ? "ok" : "err");
        return ok;
    }

    /**
     * 批量测试节点（并发 ≤ CHAIN_TEST_ALL_WORKERS）；auto=true 为首次加载自动测试：
     * 不弹打扰式 toast，仅在运行日志里记录完成结果。
     * @param {object[]} nodes 待测试节点
     * @param {{auto?: boolean}} [opts]
     */
    async function runChainTestBatch(nodes, opts) {
        var options = opts || {};
        var auto = !!options.auto;
        if (!state.chain.enabled || state.chain.testingAll) return;
        var list = Array.isArray(nodes) ? nodes.slice() : [];
        if (!list.length) return;
        state.chain.testingAll = true;
        if (chainEl.btnTestAll) chainEl.btnTestAll.disabled = true;
        for (var j = 0; j < list.length; j += 1) updateChainItem(list[j]);
        var index = 0;
        var done = 0;
        var okCount = 0;
        var total = list.length;
        var workers = [];
        async function worker() {
            while (index < list.length) {
                var node = list[index];
                index += 1;
                var ok = await testChainNode(node, false);
                done += 1;
                if (ok) okCount += 1;
                updateChainSummary("已测 " + done + "/" + total + " · 可用 " + okCount);
            }
        }
        try {
            var workerCount = Math.min(CHAIN_TEST_ALL_WORKERS, total);
            for (var w = 0; w < workerCount; w += 1) workers.push(worker());
            await Promise.all(workers);
        } catch (e) {
            log("批量测试链式节点异常：" + chainErrText(e), "err");
        } finally {
            state.chain.testingAll = false;
            if (chainEl.btnTestAll) chainEl.btnTestAll.disabled = false;
            renderChainList();
            if (auto) updateChainSummary();
            else updateChainSummary("可用 " + okCount + "/" + total);
        }
        log("链式节点" + (auto ? "自动" : "全部") + "测试完成：可用 " + okCount + "/" + total, okCount > 0 ? "ok" : "err");
        if (!auto) toast("测试完成：可用 " + okCount + "/" + total, okCount > 0 ? "ok" : "err");
    }

    /** 全部测试：忽略缓存强制重测全部已添加节点（并发 ≤ 4）。 */
    async function testAllChainNodes() {
        if (!state.chain.enabled) return;
        if (state.chain.testingAll) {
            toast("正在测试中，请稍候", "info");
            return;
        }
        var nodes = state.chain.nodes.slice();
        if (!nodes.length) {
            toast("还没有可测试的链式节点", "info");
            return;
        }
        await runChainTestBatch(nodes, { auto: false });
    }

    /* ---------- 删除：行内二次确认（删除 → 确定）→ 灰卡保留 → 撤回图标恢复 ---------- */

    /** 把某节点的删除按钮还原为默认「删除」样式（红色描边 + i-trash）。 */
    function chainResetDeleteButton(id) {
        var refs = state.chain.itemEls[id];
        if (!refs || !refs.btnDel) return;
        var btn = refs.btnDel;
        btn.className = "mini-btn is-danger";
        btn.textContent = "";
        btn.appendChild(chainIcon("i-trash"));
        var label = document.createElement("span");
        label.textContent = "删除";
        btn.appendChild(label);
        btn.disabled = false;
        var node = findChainNodeById(id);
        if (node) btn.setAttribute("aria-label", "删除 " + String(node.name || ""));
    }

    /** 把某节点的删除按钮切换为确认态「确定」（红色实心 + i-check）。 */
    function chainSetDeleteBtnConfirm(node) {
        var refs = node && node.id ? state.chain.itemEls[node.id] : null;
        if (!refs || !refs.btnDel) return;
        var btn = refs.btnDel;
        btn.className = "mini-btn is-confirm";
        btn.textContent = "";
        btn.appendChild(chainIcon("i-check"));
        var label = document.createElement("span");
        label.textContent = "确定";
        btn.appendChild(label);
        btn.disabled = false;
        btn.setAttribute("aria-label", "确认删除 " + String(node.name || ""));
    }

    /** 取消「确定」二次确认态（复位按钮并清除定时器）。 */
    function chainClearDeleteConfirm() {
        if (state.chain.confirmDeleteTimer) {
            try { window.clearTimeout(state.chain.confirmDeleteTimer); } catch (e) { /* 忽略 */ }
            state.chain.confirmDeleteTimer = 0;
        }
        var id = state.chain.confirmDeleteId;
        state.chain.confirmDeleteId = "";
        if (!id) return;
        chainResetDeleteButton(id);
    }

    /**
     * 点击「删除」按钮：第一次只把按钮变「确定」（不发请求，4s 未再点自动还原）；
     * 第二次点击「确定」才真正删除。
     */
    function chainOnDeleteClick(node) {
        if (!state.chain.enabled || !node || !node.id) return;
        if (chainDragState || chainPress) return;
        if (state.chain.confirmDeleteId !== node.id) {
            chainClearDeleteConfirm();
            state.chain.confirmDeleteId = node.id;
            chainSetDeleteBtnConfirm(node);
            var targetId = node.id;
            try {
                state.chain.confirmDeleteTimer = window.setTimeout(function () {
                    if (state.chain.confirmDeleteId === targetId) chainClearDeleteConfirm();
                }, CHAIN_DELETE_CONFIRM_MS);
            } catch (e) {
                state.chain.confirmDeleteTimer = 0;
            }
            return;
        }
        chainClearDeleteConfirm();
        deleteChainNode(node);
    }

    /**
     * 真正删除节点：发 DELETE 到后端；成功后**不从列表移除**，而是转为「已删除待撤回」灰卡。
     * 待撤回信息只保存在当前页面内存（state.chain.removed），刷新页面后自然消失。
     */
    async function deleteChainNode(node) {
        if (!state.chain.enabled || !node || !node.id) return;
        var idx = chainIndexOfNodeId(node.id);
        if (idx < 0) return;
        var refs = state.chain.itemEls[node.id];
        if (refs && refs.btnDel) refs.btnDel.disabled = true;
        var r;
        try {
            r = await api("/api/chain?id=" + encodeURIComponent(node.id), { method: "DELETE" });
        } catch (e) {
            var failMsg = chainErrText(e);
            toast("删除失败：" + failMsg, "err");
            log("删除链式节点失败：" + failMsg, "err");
            chainResetDeleteButton(node.id);
            updateChainItem(node);
            return;
        }
        if (!r.ok || !r.body || r.body.ok !== true) {
            var msg = r.body && r.body.error ? r.body.error : errOf(r);
            toast("删除失败：" + msg, "err");
            log("删除链式节点失败：" + msg, "err");
            chainResetDeleteButton(node.id);
            updateChainItem(node);
            return;
        }
        /* 后端已删：前端保留为灰卡（可撤回），不调用 loadChainList（避免灰卡被清掉） */
        var curIdx = chainIndexOfNodeId(node.id);
        if (curIdx < 0) curIdx = idx;
        var st = state.chain.statuses[node.id] || null;
        var snapshot = null;
        if (st && (st.state === "ok" || st.state === "fail")) {
            snapshot = {};
            for (var k in st) {
                if (Object.prototype.hasOwnProperty.call(st, k)) snapshot[k] = st[k];
            }
        }
        state.chain.nodes = state.chain.nodes.filter(function (n) { return !n || n.id !== node.id; });
        state.chain.removed.push({ node: node, index: curIdx, status: snapshot, restoring: false });
        delete state.chain.statuses[node.id];
        chainCacheDrop(node.id);
        log("已删除链式节点「" + node.name + "」（可在卡片上撤回）", "ok");
        toast("已删除「" + node.name + "」· 点卡片右侧撤回按钮可恢复", "ok");
        renderChainList();
        renderCmList();
    }

    /** 把已删除待撤回的灰卡按原位置注入列表（不参与拖拽 / 落位计算 / itemEls）。 */
    function chainInjectRemovedCards() {
        if (!chainEl.list) return;
        var removed = Array.isArray(state.chain.removed) ? state.chain.removed : [];
        if (!removed.length) return;
        var ordered = removed.slice().sort(function (a, b) { return (Number(a.index) || 0) - (Number(b.index) || 0); });
        for (var i = 0; i < ordered.length; i += 1) {
            var entry = ordered[i];
            if (!entry || !entry.node) continue;
            var el = buildRemovedChainCard(entry);
            if (!el) continue;
            var kids = chainEl.list.children || [];
            var at = Math.max(0, Math.min(Number(entry.index) || 0, kids.length));
            var ref = kids[at] || null;
            if (typeof chainEl.list.insertBefore === "function") chainEl.list.insertBefore(el, ref);
            else chainEl.list.appendChild(el);
        }
    }

    /** 构建「已删除待撤回」灰卡：整卡灰显、不可拖 / 不可测 / 不可复制，仅保留撤回图标按钮。 */
    function buildRemovedChainCard(entry) {
        var node = entry && entry.node ? entry.node : null;
        if (!node || !node.id) return null;
        var item = document.createElement("article");
        item.className = "chain-card is-removed";
        item.setAttribute("data-chain-id", node.id);
        item.setAttribute("data-chain-removed", "1");
        item.setAttribute("role", "listitem");
        /* 注意：不能在整卡上设 aria-disabled="true"——会传播给卡片内仍可用的「撤回」按钮，导致读屏 / 自动化把撤回也当成禁用 */
        item.setAttribute("aria-label", "已删除「" + String(node.name || "") + "」，可点击撤回按钮恢复");
        var handle = chainDragHandle();
        if (handle.removeAttribute) handle.removeAttribute("title");
        item.appendChild(handle);

        var tile = document.createElement("span");
        tile.className = "proto-tile";
        var protoText = String(node.protocol || "").toUpperCase();
        tile.textContent = protoText;
        tile.setAttribute("aria-label", "协议 " + protoText);
        item.appendChild(tile);

        var body = document.createElement("div");
        body.className = "chain-card-body";
        var top = document.createElement("div");
        top.className = "chain-card-top";
        var name = document.createElement("span");
        name.className = "chain-name";
        name.textContent = node.name;
        top.appendChild(name);

        var isCm = node.source === "cm";
        var source = document.createElement("span");
        source.className = "tag-src " + (isCm ? "is-cm" : "is-custom");
        source.appendChild(chainIcon(isCm ? "i-pool" : "i-plug"));
        var sourceText = document.createElement("span");
        sourceText.textContent = isCm ? "CM 代理池" : "自定义";
        source.appendChild(sourceText);
        top.appendChild(source);

        if (node.username) {
            var authTag = document.createElement("span");
            authTag.className = "tag-src is-auth";
            authTag.setAttribute("title", "已配置账密认证");
            authTag.setAttribute("aria-label", "账密认证");
            authTag.appendChild(chainIcon("i-key"));
            top.appendChild(authTag);
        }
        body.appendChild(top);

        var meta = document.createElement("div");
        meta.className = "chain-card-meta";
        var st = entry.status || null;
        chainFillIpLine(meta, st);
        if (st && st.state === "ok" && st.ip) {
            var geo = chainGeoNode(st);
            if (geo) meta.appendChild(geo);
        }
        /* 灰卡里的复制胶囊不可点 */
        var metaBtns = typeof meta.querySelectorAll === "function" ? meta.querySelectorAll("button") : [];
        for (var mb = 0; mb < metaBtns.length; mb += 1) {
            metaBtns[mb].disabled = true;
            metaBtns[mb].tabIndex = -1;
            if (metaBtns[mb].removeAttribute) metaBtns[mb].removeAttribute("data-ip");
        }
        body.appendChild(meta);
        item.appendChild(body);

        var side = document.createElement("div");
        side.className = "chain-side";

        var status = document.createElement("span");
        status.className = "chip chain-status is-muted";
        status.setAttribute("title", "已删除，可点右侧撤回按钮恢复");
        var dot = document.createElement("span");
        dot.className = "chip-dot";
        dot.setAttribute("aria-hidden", "true");
        status.appendChild(dot);
        var statusText = document.createElement("span");
        statusText.className = "chain-status-text";
        statusText.textContent = "已删除";
        status.appendChild(statusText);
        side.appendChild(status);

        var btnTest = document.createElement("button");
        btnTest.type = "button";
        btnTest.className = "mini-btn";
        btnTest.disabled = true;
        btnTest.tabIndex = -1;
        btnTest.setAttribute("aria-label", "测试（已删除，不可用）");
        btnTest.appendChild(chainIcon("i-refresh"));
        var btnTestText = document.createElement("span");
        btnTestText.textContent = "测试";
        btnTest.appendChild(btnTestText);
        side.appendChild(btnTest);

        var btnUndo = document.createElement("button");
        btnUndo.type = "button";
        btnUndo.className = "mini-btn is-undo";
        btnUndo.setAttribute("data-chain-undo", "1");
        btnUndo.setAttribute("aria-label", "撤回删除 " + String(node.name || ""));
        btnUndo.setAttribute("title", entry.restoring ? "正在撤回…" : "撤回删除");
        if (entry.restoring) {
            btnUndo.disabled = true;
            var spin = document.createElement("span");
            spin.className = "chip-spin";
            spin.setAttribute("aria-hidden", "true");
            btnUndo.appendChild(spin);
            var restoringText = document.createElement("span");
            restoringText.textContent = "撤回中…";
            btnUndo.appendChild(restoringText);
        } else {
            btnUndo.appendChild(chainIcon("i-undo"));
            var undoText = document.createElement("span");
            undoText.textContent = "撤回";
            btnUndo.appendChild(undoText);
            btnUndo.addEventListener("click", runSafely(function () { return restoreChainNode(entry); }));
        }
        side.appendChild(btnUndo);

        item.appendChild(side);
        return item;
    }

    /**
     * 撤回删除：用原节点数据重新 POST /api/chain 恢复（custom 会由后端重新验证；cm 用去掉尾部序号的名字作 baseName）。
     * 成功后按原位置插回 state.chain.nodes 并沿用已保存的测试状态；非末尾时再 PATCH 顺序回到原位。
     */
    async function restoreChainNode(entry) {
        if (!state.chain.enabled || !entry || !entry.node || entry.restoring) return;
        var node = entry.node;
        var payload;
        if (node.source === "cm") {
            var baseName = String(node.name || "").replace(/-\d+$/, "").trim();
            if (!baseName) {
                toast("撤回失败：无法还原 CM 节点名称", "err");
                return;
            }
            payload = {
                source: "cm",
                baseName: baseName,
                protocol: node.protocol,
                host: node.host,
                port: node.port,
                username: node.username || "",
                password: node.password || ""
            };
        } else {
            payload = {
                source: "custom",
                name: node.name,
                protocol: node.protocol,
                host: node.host,
                port: node.port,
                username: node.username || "",
                password: node.password || ""
            };
        }
        entry.restoring = true;
        renderChainList();
        var r = null;
        var failed = "";
        try {
            r = await api("/api/chain", { method: "POST", body: payload });
        } catch (e) {
            failed = chainErrText(e);
        }
        if (failed || !r || !r.ok || !r.body || r.body.ok !== true) {
            var msg = failed || (r && r.body && r.body.error ? r.body.error : errOf(r || { status: "?" }));
            entry.restoring = false;
            renderChainList();
            toast("撤回失败：" + msg, "err");
            log("撤回删除节点失败：" + msg, "err");
            return;
        }
        var saved = r.body.node;
        if (!saved || !saved.id) {
            entry.restoring = false;
            renderChainList();
            toast("撤回失败：后端返回异常", "err");
            return;
        }
        state.chain.removed = state.chain.removed.filter(function (it) { return it !== entry; });
        var pos = Math.max(0, Math.min(Number(entry.index) || 0, state.chain.nodes.length));
        state.chain.nodes.splice(pos, 0, saved);
        if (entry.status) state.chain.statuses[saved.id] = entry.status;
        log("已撤回删除并恢复链式节点「" + saved.name + "」", "ok");
        toast("已恢复「" + saved.name + "」", "ok");
        renderChainList();
        renderCmList();
        /* 后端把恢复的节点追加在末尾：不在末尾时 PATCH 顺序回到原位置；
           PATCH 失败时必须从服务端重新对齐（节点回到末尾），否则面板顺序与订阅 YAML 长期不一致 */
        if (pos < state.chain.nodes.length - 1) {
            var order = [];
            for (var i = 0; i < state.chain.nodes.length; i += 1) order.push(state.chain.nodes[i].id);
            var patchFailed = false;
            try {
                var pr = await api("/api/chain", { method: "PATCH", body: { order: order } });
                if (!pr || !pr.ok || !pr.body || pr.body.ok !== true) {
                    log("恢复节点原位置失败：顺序已退化为末尾", "err");
                    patchFailed = true;
                }
            } catch (e2) {
                log("恢复节点原位置失败：" + chainErrText(e2), "err");
                patchFailed = true;
            }
            if (patchFailed) {
                /* loadChainList 只重写 state.chain.nodes / statuses，待撤回卡片逻辑不受影响；
                   先对齐再提示：读失败时面板仍停在本地顺序，提示文案必须如实反映 */
                var synced = await loadChainList();
                renderCmList();
                toast(synced ? "顺序保存失败，已按服务端顺序刷新" : "顺序保存失败，且刷新失败，请手动刷新页面", "err");
            }
        }
    }

    /* ---------- 校验 / 提示工具（表单） ---------- */

    /** 节点名形态 / 重名检查（与后端一致的规则）；返回错误文案或空串。 */
    function chainNameErrorText(name) {
        var text = String(name || "").trim();
        if (!text) return "";
        for (var i = 0; i < CHAIN_RESERVED_NAMES.length; i += 1) {
            if (text === CHAIN_RESERVED_NAMES[i]) return "该名称是 mihomo 保留名，不能使用";
        }
        for (var j = 0; j < CHAIN_WARP_LABELS.length; j += 1) {
            if (text === CHAIN_WARP_LABELS[j]) return "该名称与 WARP 节点命名冲突";
        }
        if (CHAIN_WARP_NAME_RE.test(text)) return "该名称与 WARP 节点命名冲突（<协议>-<序号> 形态）";
        if (CHAIN_VPNGATE_NAME_RE.test(text)) return "该名称与 VPN Gate 节点命名冲突（-住宅-序号 / -机房-序号 结尾）";
        for (var k = 0; k < state.chain.nodes.length; k += 1) {
            var node = state.chain.nodes[k];
            if (node && node.name === text) return "已存在同名链式节点";
        }
        return "";
    }

    function chainHostLooksValid(host) {
        if (!host || host.length > 253) return false;
        return /^[A-Za-z0-9._:\-]+$/.test(host);
    }

    /** 校验自定义表单里的代理字段（不含名称）；返回 {error, payload}。 */
    function collectCustomProxy() {
        var protocol = chainEl.protocol ? String(chainEl.protocol.value || "").toLowerCase() : "";
        if (protocol !== "socks5" && protocol !== "http" && protocol !== "https") return { error: "请选择代理协议" };
        var host = chainEl.host ? chainEl.host.value.trim() : "";
        if (host.charAt(0) === "[" && host.charAt(host.length - 1) === "]") host = host.slice(1, -1).trim();
        if (!chainHostLooksValid(host)) return { error: "请填写合法的代理服务器地址" };
        var portText = chainEl.port ? chainEl.port.value.trim() : "";
        if (!/^\d{1,5}$/.test(portText)) return { error: "端口必须是 1–65535 的整数" };
        var port = Number(portText);
        if (!isFinite(port) || port < 1 || port > 65535) return { error: "端口必须是 1–65535 的整数" };
        var username = chainEl.username ? chainEl.username.value.trim() : "";
        var password = chainEl.password ? chainEl.password.value : "";
        if ((username.length > 0) !== (password.length > 0)) return { error: "用户名与密码必须同时填写或同时留空" };
        if (username.length > 255 || password.length > 255) return { error: "用户名或密码过长" };
        return {
            error: "",
            payload: { protocol: protocol, host: host, port: port, username: username, password: password }
        };
    }

    function chainSetFormError(msg) {
        if (!chainEl.formError) return;
        if (msg) {
            chainEl.formError.textContent = String(msg);
            chainEl.formError.hidden = false;
        } else {
            chainEl.formError.textContent = "";
            chainEl.formError.hidden = true;
        }
    }

    function chainSetCheckResult(res) {
        if (!chainEl.checkResult) return;
        chainEl.checkResult.textContent = "";
        if (!res) {
            chainEl.checkResult.hidden = true;
            setClass(chainEl.checkResult, "chain-check-result");
            return;
        }
        chainEl.checkResult.hidden = false;
        var cls = "chain-check-result";
        var iconId = "i-info";
        if (res.state === "ok") {
            cls += " is-ok";
            iconId = "i-check-circle";
        } else if (res.state === "fail") {
            cls += " is-fail";
            iconId = "i-alert-circle";
        } else {
            cls += " is-wait";
            iconId = "i-refresh";
        }
        setClass(chainEl.checkResult, cls);
        chainEl.checkResult.appendChild(chainIcon(iconId));
        var text = document.createElement("span");
        text.textContent = res.text || "";
        chainEl.checkResult.appendChild(text);
    }

    function chainUpdateNameError() {
        if (!chainEl.nameError) return;
        var name = chainEl.name ? chainEl.name.value.trim() : "";
        var err = name ? chainNameErrorText(name) : "";
        if (err) {
            chainEl.nameError.textContent = err;
            chainEl.nameError.hidden = false;
        } else {
            chainEl.nameError.textContent = "";
            chainEl.nameError.hidden = true;
        }
    }

    function chainUpdateProtocolHint() {
        if (!chainEl.protocolHint) return;
        var protocol = chainEl.protocol ? String(chainEl.protocol.value || "").toLowerCase() : "";
        chainEl.protocolHint.hidden = protocol !== "https";
    }

    /** 预览里的 host 形态：IPv6 自动补方括号（仅用于预览，不回写输入框）。 */
    function chainPreviewHost(raw) {
        var host = String(raw || "").trim();
        if (!host) return "";
        if (host.charAt(0) === "[" && host.charAt(host.length - 1) === "]") host = host.slice(1, -1);
        if (host.indexOf(":") >= 0) host = "[" + host + "]";
        return host;
    }

    /** 实时解析预览：protocol://host:port；未填完整用占位符，账密不成对时警示。 */
    function chainRenderPreview() {
        if (!chainEl.previewCode) return;
        var protocol = chainEl.protocol ? String(chainEl.protocol.value || "").toLowerCase() : "socks5";
        var host = chainPreviewHost(chainEl.host ? chainEl.host.value : "");
        var port = chainEl.port ? String(chainEl.port.value || "").trim() : "";
        var complete = host.length > 0 && port.length > 0;
        chainEl.previewCode.textContent = protocol + "://" + (host || "<服务器>") + ":" + (port || "<端口>");
        if (chainEl.preview) chainEl.preview.classList.toggle("is-empty", !complete);
        var hasUser = chainEl.username ? chainEl.username.value.trim().length > 0 : false;
        var hasPass = chainEl.password ? chainEl.password.value.length > 0 : false;
        var mismatch = hasUser !== hasPass;
        var extra = "";
        if (mismatch) extra = "· 用户名与密码需同时填写";
        else if (hasUser && hasPass) extra = "· 已填写账密认证";
        if (chainEl.previewExtra) {
            chainEl.previewExtra.textContent = extra;
            chainEl.previewExtra.classList.toggle("is-warn", mismatch);
        }
    }

    /** 同步密码显隐按钮：图标、aria-label 与 aria-pressed 跟随密码框类型。 */
    function chainSyncPassToggle() {
        if (!chainEl.passToggle || !chainEl.password) return;
        var showing = chainEl.password.type === "text";
        chainEl.passToggle.setAttribute("aria-label", showing ? "隐藏密码" : "显示密码");
        chainEl.passToggle.setAttribute("aria-pressed", showing ? "true" : "false");
        var use = chainEl.passToggle.querySelector("use");
        if (use) use.setAttribute("href", showing ? "#i-eye-off" : "#i-eye");
    }

    /** 用户名与密码是否只填了一个（前端即时提示与禁用「可用性验证」）。 */
    function chainCredentialsMismatch() {
        var username = chainEl.username ? chainEl.username.value.trim() : "";
        var password = chainEl.password ? chainEl.password.value : "";
        return (username.length > 0) !== (password.length > 0);
    }

    function chainUpdateCheckButton() {
        if (chainEl.btnSubmit) {
            var name = chainEl.name ? chainEl.name.value.trim() : "";
            var nameError = chainNameErrorText(name);
            var canSubmit = state.chain.checkPassed && !state.chain.submitting && !!name && !nameError;
            chainEl.btnSubmit.disabled = !canSubmit;
            chainEl.btnSubmit.textContent = state.chain.submitting ? "添加中…" : "添加";
        }
        if (chainEl.btnCheck) {
            chainEl.btnCheck.disabled = state.chain.verifying || state.chain.submitting || chainCredentialsMismatch();
        }
        if (chainEl.btnCheckText) chainEl.btnCheckText.textContent = state.chain.verifying ? "验证中…" : "可用性验证";
    }

    /** 任意表单字段变化：作废进行中的验证结果并禁用「添加」。 */
    function onChainFormInput() {
        state.chain.verifyToken += 1;
        state.chain.verifying = false;
        state.chain.checkPassed = false;
        state.chain.checkToken = "";
        chainSetCheckResult(null);
        chainSetFormError(chainCredentialsMismatch() ? "用户名与密码必须同时填写或同时留空" : "");
        chainUpdateProtocolHint();
        chainUpdateNameError();
        chainRenderPreview();
        chainUpdateCheckButton();
    }

    /* ---------- 弹窗开关 / 模式切换 ---------- */

    function resetChainCustomForm() {
        if (chainEl.name) chainEl.name.value = "";
        if (chainEl.protocol) chainEl.protocol.value = "socks5";
        if (chainEl.port) chainEl.port.value = "";
        if (chainEl.host) chainEl.host.value = "";
        if (chainEl.username) chainEl.username.value = "";
        if (chainEl.password) {
            chainEl.password.value = "";
            chainEl.password.type = "password";
        }
        if (chainEl.passToggle) chainSyncPassToggle();
        state.chain.checkPassed = false;
        state.chain.verifying = false;
        state.chain.submitting = false;
        state.chain.verifyToken += 1;
        state.chain.checkToken = "";
        chainSetFormError("");
        chainSetCheckResult(null);
        chainUpdateProtocolHint();
        chainUpdateNameError();
        chainRenderPreview();
        chainUpdateCheckButton();
    }

    function setChainMode(mode) {
        var next = mode === "cm" ? "cm" : "custom";
        state.chain.mode = next;
        if (chainEl.modeCustom && chainEl.modeCm) {
            chainEl.modeCustom.classList.toggle("is-active", next === "custom");
            chainEl.modeCm.classList.toggle("is-active", next === "cm");
            chainEl.modeCustom.setAttribute("aria-selected", next === "custom" ? "true" : "false");
            chainEl.modeCm.setAttribute("aria-selected", next === "cm" ? "true" : "false");
        }
        if (chainEl.paneCustom) chainEl.paneCustom.hidden = next !== "custom";
        if (chainEl.paneCm) chainEl.paneCm.hidden = next !== "cm";
        if (next === "cm" && state.chain.enabled && !state.chain.cmEntries.length && !state.chain.cmLoading) {
            loadCmProxyList();
        }
    }

    function openChainModal() {
        if (!state.chain.enabled) return;
        cacheChainEls();
        resetChainCustomForm();
        setChainMode("custom");
        if (chainEl.cmOnlyUsable) chainEl.cmOnlyUsable.checked = !!state.chain.cmOnlyUsable;
        state.chain.modalOpen = true;
        if (chainEl.modalBackdrop) {
            chainEl.modalBackdrop.hidden = false;
            void chainEl.modalBackdrop.offsetWidth;
            chainEl.modalBackdrop.classList.add("is-open");
        }
        document.body.classList.add("modal-open");
        window.setTimeout(function () {
            if (chainEl.name && typeof chainEl.name.focus === "function") {
                try { chainEl.name.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
            }
        }, 60);
    }

    function closeChainModal() {
        if (!state.chain.modalOpen) return;
        state.chain.modalOpen = false;
        // 丢弃进行中的验证（自定义 / CM 池），防止关闭后旧结果回写界面
        state.chain.verifyToken += 1;
        state.chain.cmToken += 1;
        state.chain.verifying = false;
        state.chain.cmLoading = false;
        state.chain.cmLoadFailed = false;
        // 清空 CM 池临时状态：下次打开弹窗切到 CM 标签时重新拉取并验证，避免残留「验证中…」
        state.chain.cmEntries = [];
        state.chain.cmEls = [];
        state.chain.cmEmptyEl = null;
        state.chain.cmAdding = {};
        state.chain.cmRegions = [];
        state.chain.cmRegion = "";
        renderCmRegionOptions([]);
        if (chainEl.cmList) chainEl.cmList.textContent = "";
        if (chainEl.cmSummary) {
            chainEl.cmSummary.textContent = "选择地区后自动验证该地区的代理 · " + CHAIN_MS_NOTE;
        }
        if (chainEl.cmStatus) chainEl.cmStatus.textContent = "加载后请先在上方选择地区";
        if (chainEl.cmLoad) chainEl.cmLoad.disabled = false;
        if (chainEl.modalBackdrop) {
            chainEl.modalBackdrop.classList.remove("is-open");
            window.setTimeout(function () {
                if (!state.chain.modalOpen && chainEl.modalBackdrop) chainEl.modalBackdrop.hidden = true;
                // 关闭后把焦点还给「添加代理」按钮，便于键盘用户继续操作
                if (!state.chain.modalOpen && chainEl.btnAdd && document.contains(chainEl.btnAdd)) {
                    try { chainEl.btnAdd.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
                }
            }, 180);
        }
        document.body.classList.remove("modal-open");
    }

    /**
     * 自定义代理验证成功的提示文案：可用 · CF 边缘节点 → 代理 N ms · 落地 IP <ip>（<国家> · <城市>）。
     * 字段缺失时逐级降级（只显示 ip 或只显示 ms）；毫秒统一称「探测耗时」。
     * @param {any} body /api/check 响应体
     * @returns {string}
     */
    function chainCheckOkText(body) {
        var b = body || {};
        var ms = Number(b.responseTime) || 0;
        var geoParts = [];
        if (b.country) geoParts.push(String(b.country));
        if (b.city) geoParts.push(String(b.city));
        var geo = geoParts.join(" · ");
        var parts = [];
        if (ms > 0) parts.push("CF 边缘节点 → 代理 " + ms + " ms");
        if (b.ip) parts.push("落地 IP " + String(b.ip) + (geo ? "（" + geo + "）" : ""));
        else if (geo) parts.push(geo);
        if (!parts.length) return "可用（CF 边缘节点到代理探测成功）";
        return "可用 · " + parts.join(" · ");
    }

    /* ---------- 自定义代理：验证 / 添加 ---------- */

    async function onChainVerify() {
        if (state.chain.verifying || state.chain.submitting) return;
        var name = chainEl.name ? chainEl.name.value.trim() : "";
        if (!name) {
            chainSetFormError("请输入节点名称");
            state.chain.checkPassed = false;
            state.chain.checkToken = "";
            chainUpdateCheckButton();
            return;
        }
        var nameError = chainNameErrorText(name);
        if (nameError) {
            chainSetFormError(nameError);
            state.chain.checkPassed = false;
            state.chain.checkToken = "";
            chainUpdateCheckButton();
            return;
        }
        var collected = collectCustomProxy();
        if (collected.error) {
            chainSetFormError(collected.error);
            state.chain.checkPassed = false;
            state.chain.checkToken = "";
            chainUpdateCheckButton();
            return;
        }
        chainSetFormError("");
        var token = state.chain.verifyToken + 1;
        state.chain.verifyToken = token;
        state.chain.verifying = true;
        state.chain.checkPassed = false;
        state.chain.checkToken = "";
        chainSetCheckResult({ state: "wait", text: "正在验证代理可用性…" });
        chainUpdateCheckButton();
        var r = null;
        var failed = "";
        try {
            r = await api("/api/check", { method: "POST", body: collected.payload });
        } catch (e) {
            failed = chainErrText(e);
        }
        if (token !== state.chain.verifyToken) return;
        state.chain.verifying = false;
        if (failed) {
            state.chain.checkToken = "";
            chainSetCheckResult({ state: "fail", text: "验证失败：" + failed });
            chainUpdateCheckButton();
            return;
        }
        if (r && r.ok && r.body && r.body.success === true) {
            state.chain.checkPassed = true;
            /* 服务端签发的验证凭据：带上后添加时免重复验证；缺失则为空串，后端会回退为重新验证 */
            state.chain.checkToken = r.body.verifyToken ? String(r.body.verifyToken) : "";
            chainSetCheckResult({ state: "ok", text: chainCheckOkText(r.body) });
        } else {
            state.chain.checkToken = "";
            var reason = r && r.body && r.body.error ? r.body.error : (r ? errOf(r) : "未知错误");
            chainSetCheckResult({ state: "fail", text: "验证失败：" + reason });
        }
        chainUpdateCheckButton();
    }

    async function onChainSubmit() {
        if (!state.chain.checkPassed || state.chain.submitting) return;
        var collected = collectCustomProxy();
        if (collected.error) {
            chainSetFormError(collected.error);
            state.chain.checkPassed = false;
            chainUpdateCheckButton();
            return;
        }
        var name = chainEl.name ? chainEl.name.value.trim() : "";
        var nameError = chainNameErrorText(name);
        if (!name) {
            chainSetFormError("请输入节点名称");
            chainUpdateCheckButton();
            return;
        }
        if (nameError) {
            chainSetFormError(nameError);
            chainUpdateCheckButton();
            return;
        }
        chainSetFormError("");
        var payload = {
            source: "custom",
            name: name,
            protocol: collected.payload.protocol,
            host: collected.payload.host,
            port: collected.payload.port,
            username: collected.payload.username,
            password: collected.payload.password,
            verifyToken: state.chain.checkToken || ""
        };
        state.chain.submitting = true;
        chainUpdateCheckButton();
        var r = null;
        var failed = "";
        try {
            r = await api("/api/chain", { method: "POST", body: payload });
        } catch (e) {
            failed = chainErrText(e);
        }
        state.chain.submitting = false;
        if (failed) {
            chainSetFormError("添加失败：" + failed);
            toast("添加失败", "err");
            chainUpdateCheckButton();
            return;
        }
        if (r && r.ok && r.body && r.body.ok === true) {
            var saved = r.body.node;
            var label = saved && saved.name ? saved.name : name;
            toast("已添加「" + label + "」", "ok");
            log("已添加自定义链式节点「" + label + "」", "ok");
            closeChainModal();
            await loadChainList();
            return;
        }
        var msg = r && r.body && r.body.error ? r.body.error : (r ? errOf(r) : "未知错误");
        var code = r && r.body && r.body.code ? r.body.code : "";
        chainSetFormError("添加失败：" + msg);
        toast("添加失败：" + msg, "err");
        if (code === "CHECK_FAILED") state.chain.checkPassed = false;
        chainUpdateCheckButton();
    }

    /* ---------- CM 代理池 ---------- */

    /**
     * 与原始地址 + 3 个镜像并发拉取文本，Promise.any 取先成功者并中止其余请求。
     * @param {string} originalUrl 原始地址
     * @param {string} [description] 日志里的资源描述
     * @returns {Promise<string>}
     */
    async function fetchWithAutoMirror(originalUrl, description) {
        var desc = description || "资源";
        var candidates = [{ url: originalUrl, label: "原始链接" }];
        if (typeof originalUrl === "string" && originalUrl.indexOf(RAW_GITHUB_PREFIX) === 0) {
            for (var i = 0; i < RAW_MIRROR_DOMAINS.length; i += 1) {
                candidates.push({
                    url: RAW_MIRROR_DOMAINS[i] + originalUrl.slice(RAW_GITHUB_PREFIX.length),
                    label: "备用镜像 " + (i + 1)
                });
            }
        }
        console.log("[请求RAW] 进度: 并发拉取 " + desc + "，候选源数量=" + candidates.length);
        var controllers = [];
        for (var c = 0; c < candidates.length; c += 1) controllers.push(new AbortController());
        var hasWinner = false;
        var requests = candidates.map(function (candidate, index) {
            return (async function () {
                try {
                    console.log("[请求RAW] 进度: 发起" + candidate.label + "请求 URL=" + candidate.url);
                    var response = await fetch(candidate.url, {
                        signal: controllers[index].signal,
                        credentials: "same-origin"
                    });
                    if (!response.ok) throw new Error("HTTP " + response.status);
                    var text = await response.text();
                    return { url: candidate.url, label: candidate.label, index: index, text: text };
                } catch (error) {
                    if (!(hasWinner && error && error.name === "AbortError")) {
                        console.warn("[请求RAW] ❌ " + candidate.label + "拉取失败: " + (error && error.message ? error.message : error));
                    }
                    throw error;
                }
            })();
        });
        try {
            var winner = await Promise.any(requests);
            hasWinner = true;
            for (var w = 0; w < controllers.length; w += 1) {
                if (w !== winner.index) {
                    try { controllers[w].abort(); } catch (e) { /* 忽略 */ }
                }
            }
            console.log("[请求RAW] 成功: 从" + winner.label + "拉取 " + desc + "，长度=" + winner.text.length + " 字符");
            return winner.text;
        } catch (error) {
            var mirrorCount = Math.max(candidates.length - 1, 0);
            throw new Error(mirrorCount > 0
                ? desc + "拉取失败，已尝试原始链接和全部" + mirrorCount + "个备用镜像"
                : desc + "拉取失败，原始链接不可用");
        }
    }

    function safeDecodeText(value) {
        try {
            return decodeURIComponent(value);
        } catch (e) {
            return value;
        }
    }

    /** 解析 CM 池条目的 proxy 字符串（支持 socks5:// http:// https://、user:pass@、IPv6 方括号）。 */
    function parseCmProxyUrl(rawProxy, fallbackProtocol) {
        var text = typeof rawProxy === "string" ? rawProxy.trim() : "";
        if (!text) return null;
        var protocol = fallbackProtocol === "http" || fallbackProtocol === "https" ? fallbackProtocol : "socks5";
        var rest = text;
        var match = /^(socks5|http|https):\/\/(.+)$/i.exec(text);
        if (match) {
            protocol = match[1].toLowerCase();
            rest = match[2];
        }
        var hashIndex = rest.indexOf("#");
        if (hashIndex >= 0) rest = rest.slice(0, hashIndex);
        var atIndex = rest.lastIndexOf("@");
        var username = "";
        var password = "";
        var hostPart = rest;
        if (atIndex >= 0) {
            var auth = rest.slice(0, atIndex);
            hostPart = rest.slice(atIndex + 1);
            var colonIndex = auth.indexOf(":");
            if (colonIndex >= 0) {
                username = safeDecodeText(auth.slice(0, colonIndex));
                password = safeDecodeText(auth.slice(colonIndex + 1));
            } else {
                username = safeDecodeText(auth);
                password = "";
            }
        }
        if ((username.length > 0) !== (password.length > 0)) return null;
        hostPart = hostPart.split("/")[0].trim();
        var host = "";
        var portText = "";
        if (hostPart.charAt(0) === "[") {
            var closeIndex = hostPart.indexOf("]");
            if (closeIndex < 0) return null;
            host = hostPart.slice(1, closeIndex);
            if (hostPart.charAt(closeIndex + 1) === ":") portText = hostPart.slice(closeIndex + 2);
        } else {
            var lastColon = hostPart.lastIndexOf(":");
            if (lastColon < 0) return null;
            host = hostPart.slice(0, lastColon);
            portText = hostPart.slice(lastColon + 1);
        }
        host = host.trim();
        if (!chainHostLooksValid(host)) return null;
        if (!/^\d{1,5}$/.test(portText)) return null;
        var port = Number(portText);
        if (!isFinite(port) || port < 1 || port > 65535) return null;
        return { protocol: protocol, host: host, port: port, username: username, password: password };
    }

    function parseCmProxyEntry(item, fallbackProtocol, index) {
        if (!item || typeof item !== "object") return null;
        var parsed = parseCmProxyUrl(item.proxy, fallbackProtocol);
        if (!parsed) return null;
        var countryCn = typeof item.country_cn === "string" ? item.country_cn : "";
        var country = typeof item.country === "string" ? item.country : "";
        var countryEmoji = typeof item.country_emoji === "string" ? item.country_emoji : "";
        // 地区键：优先 country_cn，缺失回退 country，再回退「未知地区」；emoji 仅用于展示
        var regionName = countryCn.trim() || country.trim() || "未知地区";
        var continent = typeof item.continent === "string" ? item.continent.trim().toUpperCase() : "";
        var continentCn = typeof item.continent_cn === "string" ? item.continent_cn.trim() : "";
        return {
            index: index,
            protocol: parsed.protocol,
            host: parsed.host,
            port: parsed.port,
            username: parsed.username,
            password: parsed.password,
            rawProxy: String(item.proxy || ""),
            countryEmoji: countryEmoji,
            countryCn: countryCn,
            countryEn: typeof item.country_en === "string" ? item.country_en : "",
            country: country,
            // 上游若给出国家码则记录，缺失时由 country_emoji 反推（见 cmEntryFlagText）
            countryCode: typeof item.country_code === "string"
                ? item.country_code
                : (typeof item.countryCode === "string" ? item.countryCode : ""),
            city: typeof item.city === "string" ? item.city : "",
            regionKey: regionName,
            regionEmoji: countryEmoji.trim(),
            continent: cmNormalizeContinent(continent, continentCn),
            status: { state: "pending" }
        };
    }

    /** 大洲码归一：上游 continent 不在已知表里时，按 continent_cn 中文名反查，最后归入 OTHER。 */
    function cmNormalizeContinent(code, nameCn) {
        var key = String(code || "").trim().toUpperCase();
        if (Object.prototype.hasOwnProperty.call(CHAIN_CM_CONTINENTS, key)) return key;
        var cn = String(nameCn || "").trim();
        if (cn) {
            for (var c in CHAIN_CM_CONTINENTS) {
                if (Object.prototype.hasOwnProperty.call(CHAIN_CM_CONTINENTS, c) && CHAIN_CM_CONTINENTS[c].name === cn) return c;
            }
        }
        return "OTHER";
    }

    function cmContinentMeta(code) {
        var key = String(code || "").trim().toUpperCase();
        if (Object.prototype.hasOwnProperty.call(CHAIN_CM_CONTINENTS, key)) return CHAIN_CM_CONTINENTS[key];
        return CHAIN_CM_CONTINENTS.OTHER;
    }

    function cmEntryCountryText(entry) {
        return entry.countryCn || entry.countryEn || entry.country || entry.city || "未知";
    }

    /**
     * 由国旗 emoji（区域指示符 U+1F1E6–U+1F1FF 两两成对）反推两字母国家码。
     * @param {string} emoji 例如 "🇯🇵"
     * @returns {string} 例如 "JP"；无法反推返回空串
     */
    function cmFlagCodeFromEmoji(emoji) {
        var text = typeof emoji === "string" ? emoji.trim() : "";
        if (!text) return "";
        var code = "";
        var i = 0;
        while (i < text.length) {
            var cp = text.codePointAt(i);
            if (cp < 0x1F1E6 || cp > 0x1F1FF) return "";
            code += String.fromCharCode(cp - 0x1F1E6 + 65);
            i += cp > 0xFFFF ? 2 : 1;
        }
        return code.length === 2 ? code : "";
    }

    /**
     * CM 条目的双字母国家码（徽标文案）：优先上游可能给出的 code 字段，
     * 其次由 country_emoji 反推；都取不到返回空串（调用方降级为原 emoji）。
     */
    function cmEntryFlagText(entry) {
        var explicit = String(entry.countryCode || "").replace(/[^A-Za-z]/g, "");
        if (explicit.length >= 2) return explicit.slice(0, 2).toUpperCase();
        return cmFlagCodeFromEmoji(entry.countryEmoji);
    }

    /** 链式节点 / CM 条目的去重键（与后端 chainProxyKey 一致）。 */
    function chainProxyKeyOf(obj) {
        return String(obj && obj.protocol ? obj.protocol : "").toLowerCase()
            + "|" + String(obj && obj.host ? obj.host : "").toLowerCase()
            + "|" + String(obj && obj.port ? Number(obj.port) : "")
            + "|" + String(obj && obj.username ? obj.username : "");
    }

    function isCmEntryAdded(entry) {
        var key = chainProxyKeyOf(entry);
        for (var i = 0; i < state.chain.nodes.length; i += 1) {
            if (chainProxyKeyOf(state.chain.nodes[i]) === key) return true;
        }
        return false;
    }

    function cmEntryBaseName(entry) {
        var emoji = entry.countryEmoji || "🌐";
        var country = entry.countryCn || entry.countryEn || entry.country || entry.city || "未知";
        return emoji + " " + country + "-" + String(entry.protocol || "").toUpperCase();
    }

    /** 当前地区下的全部条目（按原列表顺序）。 */
    function cmRegionEntries(regionKey) {
        var out = [];
        var entries = state.chain.cmEntries || [];
        for (var i = 0; i < entries.length; i += 1) {
            var entry = entries[i];
            if (entry && entry.regionKey === regionKey) out.push(entry);
        }
        return out;
    }

    /** 按地区聚合 CM 条目：返回按数量降序、同数量按名称升序（码点稳定）排列的地区列表。 */
    function buildCmRegions(entries) {
        var map = {};
        var list = [];
        for (var i = 0; i < entries.length; i += 1) {
            var entry = entries[i];
            if (!entry) continue;
            var key = entry.regionKey || "未知地区";
            if (!Object.prototype.hasOwnProperty.call(map, key)) {
                map[key] = { key: key, label: key, emoji: entry.regionEmoji || "", count: 0, continent: entry.continent || "OTHER" };
                list.push(map[key]);
            }
            map[key].count += 1;
            if (!map[key].emoji && entry.regionEmoji) map[key].emoji = entry.regionEmoji;
        }
        list.sort(function (a, b) {
            if (b.count !== a.count) return b.count - a.count;
            if (a.key < b.key) return -1;
            if (a.key > b.key) return 1;
            return 0;
        });
        return list;
    }

    /** 地区下拉选项文案：<国旗> <地区名>（N 个）。 */
    function cmRegionLabel(region) {
        var prefix = region.emoji ? region.emoji + " " : "";
        return prefix + region.label + "（" + region.count + " 个）";
    }

    /** 重建地区下拉选项：首项固定为提醒选择的占位项，其余选项按大洲 optgroup 分组。 */
    function renderCmRegionOptions(regions, placeholderText) {
        if (!chainEl.cmRegion) return;
        chainEl.cmRegion.textContent = "";
        var placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = placeholderText || ((regions && regions.length) ? "请选择地区" : "暂无地区");
        chainEl.cmRegion.appendChild(placeholder);
        if (!regions || !regions.length) {
            chainEl.cmRegion.value = "";
            chainEl.cmRegion.disabled = true;
            return;
        }
        // 按大洲归组：组顺序固定（亚洲 → 欧洲 → 北美洲 → …），组内保持地区原有排序（数量降序）
        var groupMap = {};
        var groupCodes = [];
        for (var i = 0; i < regions.length; i += 1) {
            var code = cmNormalizeContinent(regions[i].continent, "");
            if (!groupMap[code]) {
                groupMap[code] = [];
                groupCodes.push(code);
            }
            groupMap[code].push(regions[i]);
        }
        groupCodes.sort(function (a, b) { return cmContinentMeta(a).order - cmContinentMeta(b).order; });
        for (var g = 0; g < groupCodes.length; g += 1) {
            var meta = cmContinentMeta(groupCodes[g]);
            var group = document.createElement("optgroup");
            group.label = meta.emoji + " " + meta.name;
            var groupRegions = groupMap[groupCodes[g]];
            for (var j = 0; j < groupRegions.length; j += 1) {
                var option = document.createElement("option");
                option.value = groupRegions[j].key;
                option.textContent = cmRegionLabel(groupRegions[j]);
                group.appendChild(option);
            }
            chainEl.cmRegion.appendChild(group);
        }
        chainEl.cmRegion.disabled = false;
        chainEl.cmRegion.value = "";
        chainSyncCmRegionUi();
    }

    /** 探测耗时说明（CM 面板与链式面板共用口径：只表示可用性，不代表实际速度）。 */
    var CHAIN_MS_NOTE = "毫秒数仅表示可用，不代表实际速度。";

    /** 顶部汇总：共 N 个代理 · M 个地区；并常驻探测耗时说明。 */
    function updateCmSummary(total, regionCount, failedProtocols) {
        if (!chainEl.cmSummary) return;
        if (!total) {
            chainEl.cmSummary.textContent = "共 0 个代理 · 0 个地区 · " + CHAIN_MS_NOTE;
            return;
        }
        var text = "共 " + total + " 个代理 · " + regionCount + " 个地区 · 选择地区后自动验证该地区的代理";
        if (failedProtocols && failedProtocols.length) {
            text += "（" + failedProtocols.join(" / ") + " 列表加载失败）";
        }
        chainEl.cmSummary.textContent = text + " · " + CHAIN_MS_NOTE;
    }

    function updateCmStatus(done, total, okCount) {
        if (!chainEl.cmStatus) return;
        var ok = typeof okCount === "number" ? okCount : 0;
        chainEl.cmStatus.textContent = "已验证 " + done + " / " + total + " · 可用 " + ok;
    }

    /**
     * 按「是否已选地区」切换 CM 面板显隐：未选地区时只显示引导空态，
     * 选中地区后显示计数与列表；加载中让列表与状态可见，便于看到加载提示；
     * 三源全失败时隐藏引导空态、改为显示失败状态文案（此时下拉是禁用的「加载失败」）。
     */
    function chainSyncCmRegionUi() {
        var hasRegion = !!state.chain.cmRegion;
        var loading = !!state.chain.cmLoading;
        var loadFailed = !!state.chain.cmLoadFailed;
        if (chainEl.cmRegion) chainEl.cmRegion.classList.toggle("is-placeholder", !hasRegion);
        if (chainEl.cmEmpty) chainEl.cmEmpty.hidden = hasRegion || loading || loadFailed;
        if (chainEl.cmList) chainEl.cmList.hidden = !hasRegion && !loading;
        if (chainEl.cmStatus) chainEl.cmStatus.hidden = !hasRegion && !loading && !loadFailed;
    }

    function updateCmButton(entry, refs) {
        if (!refs || !refs.btn) return;
        var btn = refs.btn;
        var status = entry.status || { state: "pending" };
        var key = chainProxyKeyOf(entry);
        var label = "添加";
        var iconId = "";
        var hidden = false;
        var disabled = true;
        var added = false;
        var primary = false;
        if (status.state === "pending" || status.state === "testing") {
            label = status.state === "testing" ? "验证中…" : "等待验证";
        } else if (status.state !== "ok") {
            hidden = true;
            label = "不可用";
        } else if (isCmEntryAdded(entry)) {
            added = true;
            label = "已添加";
            iconId = "i-check";
        } else if (state.chain.cmAdding[key]) {
            label = "添加中…";
        } else {
            label = "添加";
            disabled = false;
            primary = true;
        }
        btn.hidden = hidden;
        btn.disabled = disabled;
        if (btn.classList) {
            btn.classList.toggle("is-added", added);
            btn.classList.toggle("btn-primary", primary && !added);
        }
        btn.textContent = "";
        if (iconId) btn.appendChild(chainIcon(iconId));
        var text = document.createElement("span");
        text.textContent = label;
        btn.appendChild(text);
    }

    function updateCmItem(entry, skipHint) {
        if (!entry || typeof entry.index !== "number") return;
        var refs = state.chain.cmEls[entry.index];
        if (!refs) return;
        var status = entry.status || { state: "pending" };
        var itemClass = "cm-item";
        var statusCls = "chip cm-state is-muted";
        var statusText = "待验证";
        var title = "尚未验证";
        var spin = false;
        if (status.state === "testing") {
            itemClass += " is-testing";
            statusCls = "chip cm-state is-warn";
            statusText = "测试中…";
            title = "正在验证代理可用性";
            spin = true;
        } else if (status.state === "ok") {
            var ms = Number(status.ms) || 0;
            itemClass += " is-ok";
            if (isCmEntryAdded(entry)) itemClass += " is-added";
            statusCls = "chip cm-state is-ok";
            statusText = "可用 · " + ms + " ms";
            /* 毫秒语义：CF 边缘节点到代理的探测耗时，只表示可用性 */
            title = "CF 边缘节点到该代理的探测耗时 " + ms + " ms，仅表示可用，不代表实际速度";
        } else if (status.state === "fail") {
            itemClass += " is-dim";
            statusCls = "chip cm-state is-danger";
            statusText = "不可用";
            title = status.error ? String(status.error) : "代理验证失败";
        }
        setClass(refs.root, itemClass);
        if (refs.status) {
            setClass(refs.status, statusCls);
            refs.status.setAttribute("title", title);
            refs.status.setAttribute("aria-label", title);
            /* 状态图标可能是圆点或 spinner：整组重建保证切换干净 */
            refs.status.textContent = "";
            var lead = document.createElement("span");
            lead.className = spin ? "chip-spin" : "chip-dot";
            lead.setAttribute("aria-hidden", "true");
            refs.status.appendChild(lead);
            refs.status.appendChild(refs.statusText);
        }
        if (refs.statusText) refs.statusText.textContent = statusText;
        chainFillIpLine(refs.ipRow, status);
        updateCmButton(entry, refs);
        // 「仅显示可用」只用 hidden 隐藏（保留条目 DOM），验证中测出可用即可立即显示
        refs.root.hidden = !!state.chain.cmOnlyUsable && status.state !== "ok";
        if (!skipHint) syncCmListEmptyHint();
    }

    /** 维护「当前地区列表没有可见项」时的提示，不重建条目 DOM。 */
    function syncCmListEmptyHint() {
        if (!chainEl.cmList || !state.chain.cmRegion) return;
        var els = state.chain.cmEls || {};
        var keys = Object.keys(els);
        var visible = 0;
        for (var i = 0; i < keys.length; i += 1) {
            var refs = els[keys[i]];
            if (refs && refs.root && !refs.root.hidden) {
                visible += 1;
                break;
            }
        }
        var hint = state.chain.cmEmptyEl;
        if (hint && hint.parentNode !== chainEl.cmList) hint = null;
        if (visible > 0) {
            if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
            state.chain.cmEmptyEl = null;
            return;
        }
        if (!hint) {
            hint = document.createElement("p");
            hint.className = "cm-list-hint";
            state.chain.cmEmptyEl = hint;
            chainEl.cmList.appendChild(hint);
        }
        var pending = 0;
        var entries = cmRegionEntries(state.chain.cmRegion);
        for (var j = 0; j < entries.length; j += 1) {
            var st = entries[j].status || { state: "pending" };
            if (st.state === "pending" || st.state === "testing") {
                pending += 1;
                break;
            }
        }
        if (state.chain.cmOnlyUsable) {
            hint.textContent = pending ? "正在验证该地区的代理，暂无可用代理…" : "该地区还没有验证为可用的代理";
        } else {
            hint.textContent = "该地区暂无可展示的代理";
        }
    }

    /** 加载骨架屏：3 条占位（aria-hidden，纯装饰）。 */
    function cmSkeletonNodes() {
        var out = [];
        for (var i = 0; i < 3; i += 1) {
            var row = document.createElement("div");
            row.className = "cm-skel";
            row.setAttribute("aria-hidden", "true");
            var flag = document.createElement("span");
            flag.className = "sk-flag";
            row.appendChild(flag);
            var main = document.createElement("div");
            main.className = "sk-main";
            var l1 = document.createElement("span");
            l1.className = "sk-line w60";
            main.appendChild(l1);
            var l2 = document.createElement("span");
            l2.className = "sk-line w40";
            main.appendChild(l2);
            row.appendChild(main);
            var btn = document.createElement("span");
            btn.className = "sk-btn";
            row.appendChild(btn);
            out.push(row);
        }
        return out;
    }

    function renderCmList() {
        if (!chainEl.cmList) return;
        chainEl.cmList.textContent = "";
        state.chain.cmEls = [];
        state.chain.cmEmptyEl = null;
        chainSyncCmRegionUi();
        if (state.chain.cmLoading) {
            var skeletons = cmSkeletonNodes();
            for (var s = 0; s < skeletons.length; s += 1) chainEl.cmList.appendChild(skeletons[s]);
            return;
        }
        var allEntries = state.chain.cmEntries || [];
        if (!allEntries.length) {
            var empty = document.createElement("p");
            empty.className = "cm-list-hint";
            empty.textContent = "暂无可展示的代理，点击「重新加载」重试";
            chainEl.cmList.appendChild(empty);
            return;
        }
        // 只渲染当前选中地区的代理（避免上千行 DOM）；未选地区时只显示提示
        var regionKey = state.chain.cmRegion;
        if (!regionKey) {
            var pick = document.createElement("p");
            pick.className = "cm-list-hint";
            pick.textContent = "请先在上方选择地区，选择后会自动验证该地区的代理";
            chainEl.cmList.appendChild(pick);
            return;
        }
        var entries = [];
        for (var r = 0; r < allEntries.length; r += 1) {
            if (allEntries[r].regionKey === regionKey) entries.push(allEntries[r]);
        }
        if (!entries.length) {
            var noRegion = document.createElement("p");
            noRegion.className = "cm-list-hint";
            noRegion.textContent = "该地区暂无可展示的代理";
            chainEl.cmList.appendChild(noRegion);
            return;
        }
        for (var i = 0; i < entries.length; i += 1) {
            var entry = entries[i];
            var item = document.createElement("div");
            item.className = "cm-item";

            var flag = document.createElement("span");
            var flagText = cmEntryFlagText(entry);
            // 取不到两字母国家码时降级：保留原 emoji，仅换容器字体样式
            if (flagText) {
                flag.className = "cm-flag";
                flag.textContent = flagText;
            } else {
                flag.className = "cm-flag is-emoji";
                flag.textContent = entry.countryEmoji || "🌐";
            }
            flag.setAttribute("aria-hidden", "true");
            item.appendChild(flag);

            var main = document.createElement("div");
            main.className = "cm-main";

            var title = document.createElement("div");
            title.className = "cm-title";
            var country = document.createElement("span");
            country.className = "cm-country";
            country.textContent = cmEntryCountryText(entry);
            title.appendChild(country);
            var protoChip = document.createElement("span");
            protoChip.className = "cm-proto";
            protoChip.textContent = String(entry.protocol || "").toUpperCase();
            title.appendChild(protoChip);
            var st = document.createElement("span");
            st.className = "chip cm-state is-muted";
            var stDot = document.createElement("span");
            stDot.className = "chip-dot";
            stDot.setAttribute("aria-hidden", "true");
            st.appendChild(stDot);
            var stText = document.createElement("span");
            stText.className = "cm-state-text";
            st.appendChild(stText);
            title.appendChild(st);
            main.appendChild(title);

            /* 第二行：落地 IP 胶囊（不再展示代理地址） */
            var ipRow = document.createElement("div");
            ipRow.className = "cm-ip-row";
            main.appendChild(ipRow);
            item.appendChild(main);

            var btn = document.createElement("button");
            btn.type = "button";
            btn.className = "btn cm-add";
            btn.textContent = "添加";
            (function (boundEntry, boundBtn) {
                boundBtn.addEventListener("click", runSafely(function () { return addCmEntry(boundEntry); }));
            })(entry, btn);
            item.appendChild(btn);

            state.chain.cmEls[entry.index] = {
                root: item,
                status: st,
                statusText: stText,
                ipRow: ipRow,
                btn: btn
            };
            chainEl.cmList.appendChild(item);
            updateCmItem(entry, true);
        }
        syncCmListEmptyHint();
    }

    /** 加载 CM 代理池（自动汇总 socks5 / http / https 三个列表），不自动选地区，等用户选择。 */
    async function loadCmProxyList() {
        if (!state.chain.enabled) return;
        var token = state.chain.cmToken + 1;
        state.chain.cmToken = token;
        state.chain.cmLoading = true;
        state.chain.cmLoadFailed = false;
        state.chain.cmEntries = [];
        state.chain.cmEls = [];
        state.chain.cmEmptyEl = null;
        state.chain.cmAdding = {};
        state.chain.cmRegions = [];
        state.chain.cmRegion = "";
        renderCmRegionOptions([], "加载中…");
        if (chainEl.cmList) chainEl.cmList.textContent = "";
        renderCmList();
        if (chainEl.cmSummary) {
            chainEl.cmSummary.textContent = "正在汇总代理列表；选择地区后自动验证该地区的代理 · " + CHAIN_MS_NOTE;
        }
        if (chainEl.cmStatus) chainEl.cmStatus.textContent = "正在加载 CM 代理池（SOCKS5 / HTTP / HTTPS）…";
        if (chainEl.cmLoad) chainEl.cmLoad.disabled = true;
        var results = await Promise.all(CHAIN_CM_PROTOCOLS.map(function (protocol) {
            return fetchWithAutoMirror(CHAIN_CM_LISTS[protocol], "CM " + protocol.toUpperCase() + " 列表").then(function (text) {
                return { protocol: protocol, text: text, error: "" };
            }, function (err) {
                return { protocol: protocol, text: null, error: chainErrText(err) };
            });
        }));
        if (token !== state.chain.cmToken) return;
        var entries = [];
        var seen = {};
        var failed = [];
        for (var r = 0; r < results.length; r += 1) {
            var result = results[r];
            var list = null;
            if (!result.error) {
                try {
                    list = JSON.parse(result.text);
                } catch (e) {
                    list = null;
                }
            }
            if (!Array.isArray(list)) {
                failed.push(result.protocol.toUpperCase());
                continue;
            }
            for (var i = 0; i < list.length; i += 1) {
                var parsed = parseCmProxyEntry(list[i], result.protocol, entries.length);
                if (!parsed) continue;
                var key = chainProxyKeyOf(parsed);
                if (seen[key]) continue;
                seen[key] = true;
                entries.push(parsed);
            }
        }
        state.chain.cmLoading = false;
        if (chainEl.cmLoad) chainEl.cmLoad.disabled = false;
        if (failed.length === CHAIN_CM_PROTOCOLS.length) {
            // 三个协议列表全部失败 / 格式非法：置失败标记后再渲染，避免引导空态与禁用的下拉矛盾
            state.chain.cmLoadFailed = true;
            renderCmRegionOptions([], "加载失败");
            state.chain.cmRegions = [];
            renderCmList();
            if (chainEl.cmSummary) chainEl.cmSummary.textContent = "加载失败，暂无代理数据 · " + CHAIN_MS_NOTE;
            if (chainEl.cmStatus) chainEl.cmStatus.textContent = "加载失败：SOCKS5 / HTTP / HTTPS 列表均不可用";
            toast("CM 代理池加载失败", "err");
            log("CM 代理池加载失败：三个协议列表均不可用", "err");
            return;
        }
        state.chain.cmEntries = entries;
        var regions = buildCmRegions(entries);
        state.chain.cmRegions = regions;
        renderCmRegionOptions(regions, regions.length ? "请选择地区" : "暂无地区");
        updateCmSummary(entries.length, regions.length, failed);
        if (!entries.length) {
            // 三个列表都拉到了但没有任何可解析条目：同样无地区可选，按失败态显示状态文案
            state.chain.cmLoadFailed = true;
            state.chain.cmRegion = "";
            if (chainEl.cmStatus) chainEl.cmStatus.textContent = "列表为空或没有可解析的代理";
            renderCmList();
            return;
        }
        if (chainEl.cmRegion) chainEl.cmRegion.value = "";
        if (chainEl.cmStatus) chainEl.cmStatus.textContent = "请在上方选择地区，选择后自动验证该地区的代理";
        if (failed.length) log("CM 代理池部分列表加载失败：" + failed.join("、"), "err");
        renderCmList();
    }

    /**
     * 切换地区并验证该地区：token 已由调用方更新；旧地区的在途验证结果会被丢弃，
     * 残留的「验证中」状态复位为待验证。
     * @param {number} token 当前验证令牌
     * @param {string} regionKey 地区键
     */
    async function verifyCmRegion(token, regionKey) {
        if (token !== state.chain.cmToken) return;
        var entries = state.chain.cmEntries || [];
        for (var i = 0; i < entries.length; i += 1) {
            var item = entries[i];
            if (item && item.status && item.status.state === "testing") item.status = { state: "pending" };
            if (item) item.verifyToken = "";
        }
        state.chain.cmRegion = regionKey;
        if (chainEl.cmRegion) chainEl.cmRegion.value = regionKey;
        var regionEntries = cmRegionEntries(regionKey);
        for (var j = 0; j < regionEntries.length; j += 1) {
            regionEntries[j].status = { state: "pending" };
            regionEntries[j].verifyToken = "";
        }
        renderCmList();
        updateCmStatus(0, regionEntries.length, 0);
        await verifyCmEntries(token, regionEntries);
    }

    async function verifyCmEntries(token, entries) {
        var list = Array.isArray(entries) ? entries : [];
        var total = list.length;
        if (!total) {
            updateCmStatus(0, 0, 0);
            renderCmList();
            return;
        }
        var index = 0;
        var done = 0;
        var okCount = 0;
        var workers = [];
        async function worker() {
            while (index < list.length) {
                if (token !== state.chain.cmToken) return;
                var current = list[index];
                index += 1;
                current.status = { state: "testing" };
                current.verifyToken = "";
                updateCmItem(current);
                var result = { state: "fail", ms: 0, error: "" };
                try {
                    var r = await api("/api/check", {
                        method: "POST",
                        body: {
                            protocol: current.protocol,
                            host: current.host,
                            port: current.port,
                            username: current.username,
                            password: current.password
                        }
                    });
                    if (r.ok && r.body && r.body.success === true) {
                        result = {
                            state: "ok",
                            ms: Number(r.body.responseTime) || 0,
                            error: "",
                            ip: r.body.ip || "",
                            country: r.body.country || "",
                            countryCode: r.body.countryCode || "",
                            city: r.body.city || ""
                        };
                        /* 服务端签发的验证凭据：添加时带上可免重复验证；缺失则后端重新验证 */
                        current.verifyToken = r.body.verifyToken ? String(r.body.verifyToken) : "";
                    } else {
                        current.verifyToken = "";
                        result = { state: "fail", ms: 0, error: r.body && r.body.error ? r.body.error : errOf(r) };
                    }
                } catch (e) {
                    current.verifyToken = "";
                    result = { state: "fail", ms: 0, error: chainErrText(e) };
                }
                if (token !== state.chain.cmToken) return;
                current.status = result;
                done += 1;
                if (result.state === "ok") okCount += 1;
                updateCmItem(current);
                updateCmStatus(done, total, okCount);
            }
        }
        var workerCount = Math.min(CHAIN_CM_CHECK_WORKERS, total);
        for (var w = 0; w < workerCount; w += 1) workers.push(worker());
        await Promise.all(workers);
        if (token !== state.chain.cmToken) return;
        updateCmStatus(total, total, okCount);
        renderCmList();
        log("CM 代理池验证完成：" + (state.chain.cmRegion || "未知地区")
            + " 可用 " + okCount + "/" + total, okCount > 0 ? "ok" : "info");
    }

    async function addCmEntry(entry) {
        if (!state.chain.enabled || !entry) return;
        var status = entry.status || { state: "pending" };
        if (status.state !== "ok") return;
        if (isCmEntryAdded(entry)) return;
        var key = chainProxyKeyOf(entry);
        if (state.chain.cmAdding[key]) return;
        state.chain.cmAdding[key] = true;
        updateCmItem(entry);
        var baseName = cmEntryBaseName(entry);
        var body = {
            source: "cm",
            baseName: baseName,
            protocol: entry.protocol,
            host: entry.host,
            port: entry.port,
            username: entry.username,
            password: entry.password,
            verifyToken: entry.verifyToken || ""
        };
        var r = null;
        var failed = "";
        try {
            r = await api("/api/chain", { method: "POST", body: body });
        } catch (e) {
            failed = chainErrText(e);
        }
        delete state.chain.cmAdding[key];
        if (failed) {
            toast("添加失败：" + failed, "err");
            log("CM 代理添加失败：" + failed, "err");
            updateCmItem(entry);
            return;
        }
        if (r && r.ok && r.body && r.body.ok === true) {
            var saved = r.body.node;
            var label = saved && saved.name ? saved.name : baseName;
            toast("已添加「" + label + "」", "ok");
            log("已从 CM 代理池添加链式节点「" + label + "」", "ok");
            await loadChainList();
            renderCmList();
            return;
        }
        var msg = r && r.body && r.body.error ? r.body.error : (r ? errOf(r) : "未知错误");
        toast("添加失败：" + msg, "err");
        log("CM 代理添加失败：" + msg, "err");
        updateCmItem(entry);
    }

    /* ---------- 事件绑定 ---------- */

    function bindChain() {
        cacheChainEls();

        if (chainEl.btnAdd) {
            chainEl.btnAdd.addEventListener("click", function () {
                try {
                    openChainModal();
                } catch (e) {
                    toast("打开添加弹窗失败", "err");
                }
            });
        }
        if (chainEl.btnTestAll) chainEl.btnTestAll.addEventListener("click", runSafely(testAllChainNodes));

        if (chainEl.modalClose) {
            chainEl.modalClose.addEventListener("click", function () {
                closeChainModal();
            });
        }
        if (chainEl.modalBackdrop) {
            chainEl.modalBackdrop.addEventListener("mousedown", function (ev) {
                if (ev.target === chainEl.modalBackdrop) closeChainModal();
            });
        }
        if (chainEl.modeCustom) {
            chainEl.modeCustom.addEventListener("click", function () {
                setChainMode("custom");
            });
        }
        if (chainEl.modeCm) {
            chainEl.modeCm.addEventListener("click", function () {
                setChainMode("cm");
            });
        }

        var formFields = [chainEl.name, chainEl.protocol, chainEl.port, chainEl.host, chainEl.username, chainEl.password];
        for (var i = 0; i < formFields.length; i += 1) {
            var field = formFields[i];
            if (!field) continue;
            field.addEventListener("input", onChainFormInput);
            field.addEventListener("change", onChainFormInput);
        }
        if (chainEl.passToggle) {
            chainEl.passToggle.addEventListener("click", function () {
                if (!chainEl.password) return;
                var showing = chainEl.password.type === "text";
                chainEl.password.type = showing ? "password" : "text";
                chainSyncPassToggle();
            });
        }
        if (chainEl.btnCheck) chainEl.btnCheck.addEventListener("click", runSafely(onChainVerify));
        if (chainEl.btnSubmit) chainEl.btnSubmit.addEventListener("click", runSafely(onChainSubmit));

        if (chainEl.cmLoad) {
            chainEl.cmLoad.addEventListener("click", runSafely(function () { return loadCmProxyList(); }));
        }
        if (chainEl.cmRegion) {
            chainEl.cmRegion.addEventListener("change", function () {
                if (!state.chain.enabled || state.chain.cmLoading) return;
                var key = String(chainEl.cmRegion.value || "");
                // 切换地区：令牌 +1 丢弃旧地区在途验证结果，立即自动验证新地区
                state.chain.cmToken += 1;
                var token = state.chain.cmToken;
                if (!key) {
                    // 回到「请选择地区」占位项：停止验证并清空列表
                    state.chain.cmRegion = "";
                    var entries = state.chain.cmEntries || [];
                    for (var i = 0; i < entries.length; i += 1) {
                        if (entries[i] && entries[i].status && entries[i].status.state === "testing") entries[i].status = { state: "pending" };
                    }
                    renderCmList();
                    if (chainEl.cmStatus) chainEl.cmStatus.textContent = "请在上方选择地区，选择后自动验证该地区的代理";
                    return;
                }
                if (chainEl.cmStatus) chainEl.cmStatus.textContent = "正在验证所选地区…";
                runSafely(function () { return verifyCmRegion(token, key); })();
            });
        }
        if (chainEl.cmOnlyUsable) {
            chainEl.cmOnlyUsable.addEventListener("change", function () {
                state.chain.cmOnlyUsable = !!chainEl.cmOnlyUsable.checked;
                renderCmList();
            });
        }

        if (!chainSortBound) {
            chainSortBound = true;
            if (chainEl.list) {
                chainEl.list.addEventListener("pointerdown", chainOnPointerDown);
                chainEl.list.addEventListener("contextmenu", chainOnContextMenu);
                chainEl.list.addEventListener("keydown", chainOnListKeydown);
            }
            /* 拖拽中的移动 / 抬手 / 取消：挂到 window（捕获页面外的指针移动） */
            if (typeof window.addEventListener === "function") {
                window.addEventListener("pointermove", chainOnPointerMove);
                window.addEventListener("pointerup", chainOnPointerUp);
                window.addEventListener("pointercancel", chainOnPointerCancel);
            }
            /* 触屏拖拽激活期间阻止页面滚动（仅拖拽时生效，passive: false） */
            try {
                document.addEventListener("touchmove", chainOnTouchMove, { passive: false });
            } catch (e) {
                document.addEventListener("touchmove", chainOnTouchMove, false);
            }
            /* 拖拽中的方向键 / 确认 / 取消（卡片上的 Space / Enter 已在列表处理器里 stopPropagation） */
            document.addEventListener("keydown", chainOnKeydown);
        }

        if (!chainKeydownBound) {
            chainKeydownBound = true;
            document.addEventListener("keydown", function (ev) {
                if (!state.chain.modalOpen) return;
                if (ev.key === "Escape" || ev.keyCode === 27) {
                    ev.preventDefault();
                    closeChainModal();
                }
            });
        }
    }

    /* ------------------------------ 启动 ------------------------------ */

    async function loadInitial() {
        try {
            var loaded = await Promise.all([loadStatus(false), loadStats()]);
            var body = loaded[0];
            if (body && body.wg && body.masque) {
                log("已检测到完整凭证，可直接拉取订阅", "ok");
            } else if (body && (body.wg || body.masque)) {
                log("凭证不完整，点击「初始化注册」补齐缺失阶段", "info");
            } else if (body) {
                log("凭证尚未注册，点击「初始化注册」开始初始化", "info");
            }
            await loadSubToken();
            renderQr(true);
            renderData();
        } catch (e) {
            log("加载面板数据失败：" + (e && e.message ? e.message : e), "err");
            renderData();
        }
    }

    function boot() {
        initTheme();
        bind();
        log("订阅控制台已加载", "info");
        renderData();
        loadInitial();
        loadVersion();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot);
    } else {
        boot();
    }
})();

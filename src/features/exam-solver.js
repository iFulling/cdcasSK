import { Logger } from "../core/logger.js";
import { Utils } from "../core/utils.js";
import { SELECTORS } from "../config.js";
import { ConfigManager } from "../core/config-manager.js";
import { AiClient } from "../ai/index.js";

/** 题型：1 单选、2 多选、3 判断、4 简答、5 填空 */
const QUESTION_TYPE = Object.freeze({
    SINGLE: 1,
    MULTIPLE: 2,
    JUDGE: 3,
    SHORT_ANSWER: 4,
    FILL_BLANK: 5,
});

const CHOICE_TYPES = [
    QUESTION_TYPE.SINGLE,
    QUESTION_TYPE.MULTIPLE,
    QUESTION_TYPE.JUDGE,
];

const SUPPORTED_TYPES = [
    QUESTION_TYPE.SINGLE,
    QUESTION_TYPE.MULTIPLE,
    QUESTION_TYPE.JUDGE,
    QUESTION_TYPE.SHORT_ANSWER,
    QUESTION_TYPE.FILL_BLANK,
];

/** 系统提示：选择/判断只回选项号，避免解析时被解释文字里的字母干扰 */
const CHOICE_SYSTEM_PROMPT = "你是考试答题助手。只输出选项字母，多选连写（如 ABD），不要输出理由、标点或任何多余文字。";

/** 系统提示：简答题直接输出作答正文 */
const SHORT_ANSWER_SYSTEM_PROMPT = "你是考试答题助手。这是简答题，请直接输出准确、简洁、条理清晰的作答内容。不要输出“好的”“参考答案如下”等客套话，不要包裹多余的 Markdown 标记。";

/** 构造填空题系统提示（单空与多空区分格式约束） */
function buildBlankSystemPrompt(blankCount) {
    if (blankCount <= 1) {
        return "你是考试答题助手。这是填空题（共 1 个空）。只输出该空应填入的精确答案，不要输出序号、解释、引号或任何多余文字。";
    }
    return `你是考试答题助手。这是多空填空题（共 ${blankCount} 个空）。请严格按第 1 空到第 ${blankCount} 空的顺序输出答案，每空占一行，总共输出 ${blankCount} 行，不要输出序号、前缀、解释或任何多余文字。`;
}

/** 剥离推理模型可能附带的 <think>...</think> 思考块 */
function stripThinkTags(raw) {
    return String(raw || "")
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .replace(/<\/?think>/gi, "")
        .trim();
}

/** 剥离外层单块 Markdown 代码围栏，保留内部纯文本/代码 */
function unwrapCodeFence(text) {
    const trimmed = String(text || "").trim();
    const matched = trimmed.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/);
    return matched ? matched[1].trim() : trimmed;
}

/** 去掉单个填空答案常见的序号前缀和成对包裹引号 */
function cleanSingleBlank(line) {
    let text = String(line || "").trim();
    text = text.replace(/^(?:答案|答|第\s*\d+\s*空|空\s*\d+)\s*(?:是|为)?\s*[:：]\s*/i, "");
    text = text.replace(/^(?:\(\d+\)|（\d+）|\[\d+\]|\d+[.、)）:]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*•])\s*/, "");
    text = text.trim();
    if (text.length >= 2) {
        const pairs = [["\"", "\""], ["'", "'"], ["“", "”"], ["`", "`"]];
        for (const [left, right] of pairs) {
            if (text.startsWith(left) && text.endsWith(right)) {
                text = text.slice(1, -1).trim();
                break;
            }
        }
    }
    return text;
}

/** 从不同模型的简短回复里提取 A-H 选项，并保持原顺序去重 */
export function extractChoiceAnswer(rawAnswer) {
    const text = stripThinkTags(rawAnswer).toUpperCase();
    if (!text) return "";

    const direct = /^[A-H\s,，、/和及]+$/.test(text) ? text : "";
    const labelled = text.match(
        /(?:答案|ANSWER)\s*(?:是|为|[:：])?\s*([A-H](?:[\s,，、/和及]*[A-H])*)/
    )?.[1];
    const isolated = Array.from(
        text.matchAll(/(?:^|[^A-Z])([A-H])(?=$|[^A-Z])/g),
        match => match[1]
    ).join("");
    const letters = (direct || labelled || isolated).match(/[A-H]/g) || [];
    return [...new Set(letters)].join("");
}

/** 平台后端（PHP empty 判空）会把纯 "0" 当成空答案拒收，统一转为带引号的 "\"0\"" */
function normalizeZeroAnswer(text) {
    const trimmed = String(text ?? "").trim();
    return trimmed === "0" ? '"0"' : trimmed;
}

/**
 * 从模型回复中提取填空题各空答案。
 * 支持单空纯文本、多空逐行文本、JSON 字符串数组以及常见分隔符（| / ； / 、）。
 */
export function extractBlankAnswers(rawAnswer, expectedCount = 1) {
    const cleaned = unwrapCodeFence(stripThinkTags(rawAnswer));
    if (!cleaned) return [];

    // 优先尝试 JSON 数组（部分模型喜欢回 ["days", "seconds", "microseconds"]）
    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
        try {
            const parsed = JSON.parse(cleaned);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return parsed
                    .map(item => normalizeZeroAnswer(item))
                    .filter(Boolean);
            }
        } catch { }
    }

    const lines = cleaned
        .split(/\r?\n/)
        .map(cleanSingleBlank)
        .filter(Boolean)
        .map(normalizeZeroAnswer);

    if (expectedCount <= 1) {
        return lines.length > 0 ? [lines[0]] : [];
    }

    if (lines.length === expectedCount) {
        return lines;
    }

    // 单行或多空粘在同一行时，按常见分隔符切分
    if (lines.length === 1) {
        for (const sep of [/\s*[|｜]\s*/, /\s*[;；]\s*/, /\s*、\s*/, /\s*[,，]\s*/]) {
            const parts = lines[0]
                .split(sep)
                .map(cleanSingleBlank)
                .filter(Boolean)
                .map(normalizeZeroAnswer);
            if (parts.length === expectedCount) {
                return parts;
            }
        }
    }

    return lines;
}

/** 清洗简答题模型回复，去掉思考标签、客套前缀与外层围栏 */
export function extractShortAnswer(rawAnswer) {
    let text = unwrapCodeFence(stripThinkTags(rawAnswer));
    if (!text) return "";
    text = text.replace(/^(?:参考答案|解答|答案|答)\s*[:：]\s*/i, "");
    return normalizeZeroAnswer(text);
}

/** 平台把选项号单独放在这个元素里，例如 <span class="num">A</span> */
const OPTION_LETTER_SELECTOR = ".num";

/**
 * 取一个选项的选项号（A-H），取不到返回空串。
 *
 * 不能拿整段文字去 includes(字母)：选项正文里出现大写字母就会误中，
 * 比如答案是 D、而某个选项写着「修改 DNS 设置」。多选是多勾一个，
 * 单选更糟 —— radio 同组互斥，靠后的错误选项会把正确的顶掉，直接答错。
 *
 * 优先信 input 的 value，平台就是拿它提交的；万一那边是数字 ID，
 * 再退到专门放选项号的元素，最后才退回取文字开头的字母。
 */
function optionLetter(label) {
    const candidates = [
        label.querySelector("input")?.value,
        label.querySelector(OPTION_LETTER_SELECTOR)?.textContent,
        label.innerText
    ];
    for (const raw of candidates) {
        // 只认干净的单字母开头，"ABC" 这种连写的说明取错了地方，换下一个来源
        const matched = String(raw || "").trim().toUpperCase().match(/^([A-H])(?![A-Z])/);
        if (matched) return matched[1];
    }
    return "";
}

/** 获取题目内的所有填空输入框，按 answer_1..N 升序排列 */
function getBlankInputs(tab) {
    const rawInputs = Array.from(tab.querySelectorAll('input.exam-input, input[name^="answer_"]'))
        .filter(el => !["hidden", "radio", "checkbox", "submit", "button"].includes((el.type || "").toLowerCase()));

    return rawInputs
        .map((el, idx) => {
            const matched = (el.getAttribute("name") || "").match(/^answer_(\d+)$/i);
            return { el, order: matched ? parseInt(matched[1], 10) : 10000 + idx };
        })
        .sort((a, b) => a.order - b.order)
        .map(item => item.el);
}

/** 获取简答题文本框 */
function getShortAnswerTextarea(tab) {
    return tab.querySelector('textarea[name="answer"]') || tab.querySelector("textarea");
}

/** 原生 setter 写表单字段值并触发常见事件，确保 jQuery / yeeui 表单校验和提交能读到 */
function setFormFieldValue(el, value) {
    const proto = el.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
        setter.call(el, value);
    } else {
        el.value = value;
    }
    el.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        composed: true,
        data: value,
        inputType: "insertText",
    }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
}

/**
 * 考试页把题型放在 data-type，作业页则放在 .head .type 的中文文本里。
 * 优先按 .head .type 中文判断，其次 data-type，最后按表单 DOM 兜底。
 * 未知题型返回 NaN。
 */
function questionType(tab) {
    const main = tab.querySelector(SELECTORS.EXAM_MAIN);
    const label = main?.querySelector(SELECTORS.EXAM_TYPE)?.textContent?.trim() || "";
    if (label.includes("多选")) return QUESTION_TYPE.MULTIPLE;
    if (label.includes("判断")) return QUESTION_TYPE.JUDGE;
    if (label.includes("单选")) return QUESTION_TYPE.SINGLE;
    if (label.includes("填空")) return QUESTION_TYPE.FILL_BLANK;
    if (/简答|问答|论述|主观|编程|计算/.test(label)) return QUESTION_TYPE.SHORT_ANSWER;

    const dataType = Number.parseInt(main?.dataset.type, 10);
    if (SUPPORTED_TYPES.includes(dataType)) return dataType;

    if (getBlankInputs(tab).length > 0) return QUESTION_TYPE.FILL_BLANK;
    if (getShortAnswerTextarea(tab)) return QUESTION_TYPE.SHORT_ANSWER;
    return NaN;
}

/** 构造填空题发给 AI 的题面：将每个填空 <input> 替换为可见占位符，避免题干粘连 */
function buildBlankQuestionText(questionEl, blankCount) {
    const clone = questionEl.cloneNode(true);
    clone.querySelectorAll(".courseexamcon-submit, .btns").forEach(el => el.remove());

    const clonedInputs = Array.from(clone.querySelectorAll('input.exam-input, input[name^="answer_"]'))
        .filter(el => !["hidden", "radio", "checkbox", "submit", "button"].includes((el.type || "").toLowerCase()));

    clonedInputs.forEach((input, idx) => {
        const placeholder = blankCount <= 1 ? "______" : `___(第${idx + 1}空)___`;
        input.replaceWith(document.createTextNode(placeholder));
    });

    const body = (clone.textContent || "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    if (blankCount > 1) {
        return `${body}\n（本题共 ${blankCount} 个空，请按第 1 空到第 ${blankCount} 空顺序逐行给出答案）`;
    }
    return body;
}

/** 构造简答题发给 AI 的题面：只保留题头与题干，剔除收藏、上传附件、保存按钮等噪音 */
function buildShortAnswerQuestionText(questionEl) {
    const clone = questionEl.cloneNode(true);
    clone.querySelectorAll(".courseexamcon-submit, .btns, .answerUpload, textarea").forEach(el => el.remove());
    const head = clone.querySelector(".head")?.textContent?.replace(/\s+/g, " ").trim() || "";
    const name = clone.querySelector(".name")?.textContent?.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() || "";
    if (head && name) {
        return `${head}\n${name}`;
    }
    return (clone.textContent || "")
        .replace(/输入答案[:：]?/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/**
 * 提取当前考试/作业页面的学科上下文（课程名 + 试卷/作业标题）。
 * 考试与作业页顶部面包屑 `.curPlace .center` 形如「首页 > Python程序设计 > 考试测验」，
 * 试卷/作业标题位于 `.courseexam-list .item .title`，注入给 AI 用于消除跨语言/跨学科歧义。
 */
export function extractExamContext(root = document) {
    const breadcrumb = root.querySelector(".curPlace .center, .curPlace")?.textContent || "";
    const ignored = new Set(["首页", "个人中心", "考试测验", "课堂作业", "在线考试", "在线作业"]);
    const parts = breadcrumb
        .split(/>|＞/)
        .map(s => s.trim())
        .filter(s => s && !ignored.has(s));
    const courseName = parts[0] || "";

    const rawTitle = root.querySelector(".courseexam-list .item .title, .courseexam .title")?.textContent || "";
    const paperTitle = rawTitle.replace(/\s+/g, " ").trim();

    let prompt = "";
    if (courseName && paperTitle) {
        prompt = `当前所属课程：《${courseName}》（${paperTitle}）。请严格结合该课程所属学科、编程语言与知识体系作答。`;
    } else if (courseName) {
        prompt = `当前所属课程：《${courseName}》。请严格结合该课程所属学科、编程语言与知识体系作答。`;
    } else if (paperTitle) {
        prompt = `当前试卷信息：${paperTitle}。请结合对应学科知识体系作答。`;
    }
    return { courseName, paperTitle, prompt };
}

export class ExamSolver {
    constructor(ui) {
        this.ui = ui;
        this.running = false;
        this._contextPrompt = "";
    }
    async start() {
        if (this.running) return;
        // 配置没填全就别开始了，直接提示用户去配置面板
        const client = new AiClient(ConfigManager.aiSettings);
        const invalid = client.validate();
        if (invalid) {
            this.ui.updateStatus("搜题配置不完整");
            Logger.error(invalid);
            this.ui.notify("无法开始搜题", invalid);
            return;
        }
        this.client = client;
        this.running = true;
        const { provider, model } = client.resolve();
        const context = extractExamContext();
        this._contextPrompt = context.prompt;
        this.ui.updateStatus("开始搜题...");
        Logger.info(`开始搜题，使用 ${provider.label} · ${model}`);
        if (context.courseName || context.paperTitle) {
            const label = [
                context.courseName ? `课程《${context.courseName}》` : "",
                context.paperTitle || ""
            ].filter(Boolean).join(" · ");
            Logger.info(`已识别答题上下文：${label}`);
        }
        await this._solveLoop();
    }
    stop() {
        this.running = false;
        this.ui.updateStatus("搜题已停止");
        Logger.info("检测到手动停止，等待本题搜索完毕");
    }
    async _solveLoop() {
        const introList = document.querySelectorAll(SELECTORS.EXAM_INTRO_LIST);
        let currentIndex = this._getCurrentIndex();
        for (; currentIndex < introList.length; currentIndex++) {
            if (!this.running) break;
            const tab = document.querySelector(SELECTORS.TOPIC_TAB_PREFIX + currentIndex);
            if (!tab) continue;
            this.ui.updateStatus(`正在搜索第 ${currentIndex + 1} 题...`);
            Logger.info(`正在搜索第 ${currentIndex + 1} 题...`);
            await Utils.pause(1);
            const type = questionType(tab);
            if (CHOICE_TYPES.includes(type)) {
                await this._handleChoiceQuestion(tab, type, currentIndex);
            } else if (type === QUESTION_TYPE.FILL_BLANK) {
                await this._handleBlankQuestion(tab, currentIndex);
            } else if (type === QUESTION_TYPE.SHORT_ANSWER) {
                await this._handleShortAnswerQuestion(tab, currentIndex);
            } else {
                this.ui.updateStatus("未知题型，跳过...");
                Logger.warn(`第 ${currentIndex + 1} 题为未知题型，已跳过`);
            }
            await Utils.pause(3);
            this._nextQuestion(tab, currentIndex);
        }
        this.running = false;
        this.ui.updateStatus("搜题结束");
        Logger.info("搜题结束");
    }
    _getCurrentIndex() {
        const onHead = document.querySelector(SELECTORS.TOPIC_HEAD + ".on");
        return onHead ? parseInt(onHead.textContent) - 1 : 0;
    }
    async _handleChoiceQuestion(tab, type, index) {
        if (type === QUESTION_TYPE.MULTIPLE) {
            tab.querySelectorAll("label input").forEach(input => input.checked = false);
        }
        try {
            const questionEl = tab.querySelector(SELECTORS.EXAM_MAIN);
            const question = questionEl.innerText.replace(/\n\.\n/g, ".");
            const answer = await this._getAnswer(question, CHOICE_SYSTEM_PROMPT);
            if (answer) {
                const cleanAnswer = extractChoiceAnswer(answer);
                if (!cleanAnswer) throw new Error(`无法从 AI 返回中识别选项：${answer.slice(0, 50)}`);
                this.ui.updateStatus(`第 ${index + 1} 题答案: ${cleanAnswer}`);
                Logger.info(`第 ${index + 1} 题答案: ${cleanAnswer}`);
                const answerList = cleanAnswer.split("");
                const picked = [];
                tab.querySelectorAll("label").forEach(label => {
                    const letter = optionLetter(label);
                    if (!answerList.includes(letter)) return;
                    const input = label.querySelector("input");
                    if (!input) return;
                    input.checked = true;
                    picked.push(letter);
                });
                // 模型给的选项号页面上不存在时（例如只有四个选项却回了 E），
                // 以前是静默什么都不选，这里说一声，免得当成没跑到
                const missing = answerList.filter(letter => !picked.includes(letter));
                if (missing.length) {
                    Logger.warn(`第 ${index + 1} 题没找到选项 ${missing.join("")}，实际勾选 ${picked.join("") || "无"}`);
                }
            }
        } catch (e) {
            Logger.error("搜题出错: " + e.message);
            this.ui.updateStatus("搜题出错，跳过...");
        }
    }
    async _handleBlankQuestion(tab, index) {
        const inputs = getBlankInputs(tab);
        if (!inputs.length) {
            Logger.warn(`第 ${index + 1} 题未找到填空输入框，跳过`);
            this.ui.updateStatus("未找到填空输入框，跳过...");
            return;
        }
        try {
            const questionEl = tab.querySelector(SELECTORS.EXAM_MAIN);
            const question = buildBlankQuestionText(questionEl, inputs.length);
            const rawAnswer = await this._getAnswer(question, buildBlankSystemPrompt(inputs.length));
            if (!rawAnswer) return;

            const blanks = extractBlankAnswers(rawAnswer, inputs.length);
            if (!blanks.length) {
                throw new Error(`无法从 AI 返回中解析填空答案：${rawAnswer.slice(0, 50)}`);
            }

            inputs.forEach((input, i) => {
                if (blanks[i] !== undefined) {
                    setFormFieldValue(input, blanks[i]);
                }
            });

            const preview = blanks.slice(0, inputs.length).join(" | ");
            this.ui.updateStatus(`第 ${index + 1} 题填空已填: ${preview.slice(0, 32)}`);
            Logger.info(`第 ${index + 1} 题填空答案（${inputs.length} 空）：${preview}`);
            if (blanks.length < inputs.length) {
                Logger.warn(`第 ${index + 1} 题需要 ${inputs.length} 个空，AI 仅返回 ${blanks.length} 个，请人工补全剩余空位`);
            }
        } catch (e) {
            Logger.error("填空搜题出错: " + e.message);
            this.ui.updateStatus("填空搜题出错，跳过...");
        }
    }
    async _handleShortAnswerQuestion(tab, index) {
        const textarea = getShortAnswerTextarea(tab);
        if (!textarea) {
            Logger.warn(`第 ${index + 1} 题未找到简答输入框，跳过`);
            this.ui.updateStatus("未找到简答输入框，跳过...");
            return;
        }
        try {
            const questionEl = tab.querySelector(SELECTORS.EXAM_MAIN);
            const question = buildShortAnswerQuestionText(questionEl);
            const rawAnswer = await this._getAnswer(question, SHORT_ANSWER_SYSTEM_PROMPT);
            if (!rawAnswer) return;

            const cleanAnswer = extractShortAnswer(rawAnswer);
            if (!cleanAnswer) {
                throw new Error("AI 返回的简答内容为空");
            }

            setFormFieldValue(textarea, cleanAnswer);
            const brief = cleanAnswer.replace(/\s+/g, " ").slice(0, 36);
            this.ui.updateStatus(`第 ${index + 1} 题简答已填入`);
            Logger.info(`第 ${index + 1} 题简答已填（${cleanAnswer.length} 字）：${brief}${cleanAnswer.length > 36 ? "..." : ""}`);
        } catch (e) {
            Logger.error("简答搜题出错: " + e.message);
            this.ui.updateStatus("简答搜题出错，跳过...");
        }
    }
    /**
     * 向 AI 提问。失败会按配置重试，网络抖动或限流时不至于整题跳过。
     * 具体走哪家接口由 AiClient 决定，这里不关心。
     */
    async _getAnswer(question, systemPrompt = CHOICE_SYSTEM_PROMPT) {
        const finalSystemPrompt = this._contextPrompt
            ? `${systemPrompt}\n${this._contextPrompt}`
            : systemPrompt;
        const maxRetry = ConfigManager.aiRetry;
        let lastError;
        for (let attempt = 0; attempt <= maxRetry; attempt++) {
            if (!this.running) break;
            try {
                return await this.client.ask(question, finalSystemPrompt);
            } catch (e) {
                lastError = e;
                if (attempt < maxRetry && e?.retryable === true) {
                    Logger.warn(`请求失败（${e.message}），准备第 ${attempt + 1} 次重试`);
                    await Utils.pause(2);
                } else {
                    break;
                }
            }
        }
        throw lastError || new Error("请求失败");
    }
    _nextQuestion(tab, index) {
        const saveBtn = tab.querySelector("input[value='保存修改']");
        if (saveBtn && saveBtn.offsetParent !== null) {
            saveBtn.click();
            const nextLink = document.querySelectorAll(SELECTORS.EXAM_INTRO_LIST)[index + 1]?.querySelector("a");
            if (nextLink) nextLink.click();
        } else {
            const nextBtn = tab.querySelector("input[value='继续下一题']");
            if (nextBtn) nextBtn.click();
        }
    }
}

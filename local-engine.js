/* 买后有据 · 浏览器本地规则引擎（纯前端，无后端、无网络、无模型）。
 * 作用：把原 Node 服务里的 facts.mjs + rules.mjs 纯逻辑搬到浏览器，
 *       并通过 fetch 垫片接管 /api/config 与 /api/analyze 两个路径。
 * 原 app.js 一行不改，仍然走同一套校验与渲染流程。
 * 声明：规则演示，非 AI。不读取图片，不推断期限，不判断法定权利。 */
(() => {
  'use strict';

  const INPUT_LIMITS = Object.freeze({ receiptText: 20000, termsText: 20000, situation: 2000, desiredOutcome: 1000 });
  const FACT_LABELS = Object.freeze({ product: '商品', merchant: '商家', orderNumber: '订单号',
    purchaseDate: '购买日期', amount: '订单金额', deadline: '原文明确截止日期', policy: '商家条款原文' });
  const FACT_LIMITS = Object.freeze({ count: 12, quote: 1200, value: 500, policies: 3 });

  class AppError extends Error {
    constructor(status, code, message, retryable = false) {
      super(message);
      this.name = 'AppError';
      this.status = status;
      this.code = code;
      this.retryable = retryable;
    }
  }

  const own = (value, key) => Object.hasOwn(value, key);
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  function validateInput(value) {
    if (!object(value) || Object.keys(value).length !== 4 || Object.keys(value).some((key) => !own(INPUT_LIMITS, key))) {
      throw new AppError(400, 'INVALID_INPUT', '请求必须且只能包含四项文本材料；不能通过请求修改分析配置。');
    }
    const clean = {};
    for (const [key, limit] of Object.entries(INPUT_LIMITS)) {
      if (!own(value, key) || typeof value[key] !== 'string' || (key !== 'termsText' && !value[key].trim())) {
        throw new AppError(400, 'INVALID_INPUT', '购买凭证、问题和期望解决方式必须是非空文本；商家条款可以为空。');
      }
      if (value[key].length > limit) throw new AppError(400, 'INPUT_TOO_LONG', '文本超过服务允许的字符上限，请缩短后重新提交。');
      clean[key] = value[key]; // 不做 Unicode 归一化或修剪，保证 UTF-16 引用可回查。
    }
    return clean;
  }

  const DATE_PATTERN = String.raw`(?:\d{4}-\d{1,2}-\d{1,2}|\d{4}\/\d{1,2}\/\d{1,2}|\d{4}\.\d{1,2}\.\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日)`;
  const DATE_WHOLE = new RegExp(`^${DATE_PATTERN}$`, 'u');
  const DATE_SEARCH = new RegExp(`(?<!\\d)${DATE_PATTERN}(?!\\d)`, 'gu');
  const DEADLINE_SEARCH = new RegExp(
    `(?:截止(?:日期|时间)?(?:为|到|至|是)?|截至|最迟(?:于|为|到)?|有效期(?:至|到)|到期(?:日期|时间|日)?(?:为|是)?|届满(?:日期|日)?|(?:退换货|退货|换货|售后|保修)(?:截止)?(?:日期|期限))[\\s：:为是]*(${DATE_PATTERN})(?!\\d)|(?<!\\d)(${DATE_PATTERN})[\\s前]*(?:截止|到期)`, 'gu');

  function isAbsoluteDate(value) {
    if (typeof value !== 'string' || !DATE_WHOLE.test(value)) return false;
    const [year, month, day] = value.match(/\d+/gu).map(Number);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return year >= 1000 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
  }

  function absoluteDates(text) {
    return [...text.matchAll(DATE_SEARCH)].map((match) => match[0]).filter(isAbsoluteDate);
  }

  function deadlineReferences(text) {
    return [...text.matchAll(DEADLINE_SEARCH)].filter((match) => {
      const value = match[1] || match[2];
      const following = text.slice(match.index + match[0].length);
      return isAbsoluteDate(value) && !(match[1] && /^[ \t]*(?:起|之后|以后|后|开始|算起|次日)/u.test(following));
    }).map((match) => ({ value: match[1] || match[2], offset: match.index, length: match[0].length }));
  }

  function explicitDeadlines(text) {
    return deadlineReferences(text).map((reference) => reference.value);
  }

  function invalidFacts() {
    return new AppError(502, 'MODEL_INVALID_FACTS', '分析结果的事实结构或原文引用无效，本次分析未完成。');
  }

  function validateFacts(payload, input) {
    if (!object(payload) || Object.keys(payload).length !== 1 || !own(payload, 'facts') ||
        !Array.isArray(payload.facts) || payload.facts.length > FACT_LIMITS.count) throw invalidFacts();
    const counts = new Map();
    return payload.facts.map((fact, index) => {
      if (!object(fact) || Object.keys(fact).length !== 4 ||
          !['field', 'value', 'quote', 'source'].every((key) => own(fact, key)) ||
          typeof fact.field !== 'string' || !own(FACT_LABELS, fact.field) || !['receipt', 'terms'].includes(fact.source) ||
          typeof fact.quote !== 'string' || !fact.quote.trim() || fact.quote.length > FACT_LIMITS.quote ||
          typeof fact.value !== 'string' || !fact.value.trim() || fact.value.length > FACT_LIMITS.value) throw invalidFacts();
      const count = (counts.get(fact.field) ?? 0) + 1;
      if (count > (fact.field === 'policy' ? FACT_LIMITS.policies : 1)) throw invalidFacts();
      counts.set(fact.field, count);
      const sourceText = fact.source === 'receipt' ? input.receiptText : input.termsText;
      const offset = sourceText.indexOf(fact.quote);
      if (offset < 0 || !fact.quote.includes(fact.value)) throw invalidFacts();
      if (fact.field === 'deadline' && (!isAbsoluteDate(fact.value) ||
          !deadlineReferences(sourceText).some((reference) => reference.value === fact.value &&
            reference.offset >= offset && reference.offset + reference.length <= offset + fact.quote.length))) throw invalidFacts();
      return { id: `f${index + 1}`, field: fact.field, label: FACT_LABELS[fact.field],
        value: fact.value, quote: fact.quote, source: fact.source, offset, length: fact.quote.length };
    });
  }

  function buildAnalysis(input, facts, source, now = new Date()) {
    const have = new Set(facts.map((fact) => fact.field));
    const missingLabels = {
      product: '核对并补充商品或服务名称', merchant: '核对并补充商家名称',
      orderNumber: '核对并补充必要的订单标识（可遮盖无关信息）', purchaseDate: '核对并补充原文购买日期',
      amount: '核对并补充订单金额', deadline: '没有识别到原文明确的截止日期；请自行核对，不按天数推算',
      policy: input.termsText.trim() ? '核对并补充与问题相关的商家条款或承诺原文' : '未提供商家条款；请补充相关原文，或保留此缺项'
    };
    const missingItems = Object.entries(missingLabels).filter(([field]) => !have.has(field)).map(([, label]) => label);
    if (!input.termsText.trim() && have.has('policy')) missingItems.push('未提供独立的商家条款文字，请核对凭证中的说明是否足够');
    const verified = facts.length ? facts.map((fact) => `${fact.label}：${fact.value}（摘自${fact.source === 'receipt' ? '购买凭证' : '商家条款'}）`).join('\n') : '当前没有可逐字核对的结构化事实，请补充原始材料。';
    const draftMessage = `您好，我想就以下消费情况与您沟通。\n\n材料中可逐字核对的记录（请人工复核）：\n${verified}\n\n我描述的问题：\n${input.situation}\n\n我希望协商的解决方式：\n${input.desiredOutcome}\n\n请核对这些材料，并告知可以如何处理。`;
    return { schemaVersion: 1, source, isAI: source === 'openai', generatedAt: now.toISOString(), facts,
      missingItems, draftMessage,
      notice: source === 'rules' ? '规则演示，非AI分析。仅识别有限的原文标记；请核对原文后再使用，不判断权益或推算期限。' :
        'AI辅助提取，原文引用已做逐字检查，含义仍需你核对。草稿由服务端拼接，不判断权益或推算期限。' };
  }

  const LABELS = {
    product: '商品名称|产品名称|服务名称|商品|产品|服务|套餐|品名',
    merchant: '商家名称|店铺名称|商家|店铺|卖家|收款方',
    orderNumber: '订单编号|订单号码|订单号|交易单号|交易号',
    purchaseDate: '购买日期|购买时间|下单日期|下单时间|订单日期|成交日期|支付时间',
    amount: '实付金额|实付款|支付金额|应付金额|订单金额|金额|总计|合计|实付'
  };
  const ALL_LABELS = Object.values(LABELS).join('|');
  const EMPTY_VALUE = /^(?:未知|未提供|待补充|暂无|无|[-—]+)$/u;

  function lines(text) {
    return text.split(/\r\n|\n|\r/u).map((line) => line.trim()).filter(Boolean);
  }

  function labeledFact(field, inputLines) {
    const pattern = new RegExp(`(?:^|[ \\t，,；;|])(?:${LABELS[field]})[ \\t]*[:：][ \\t]*(.+?)(?=[ \\t，,]+(?:${ALL_LABELS})[ \\t]*[:：]|[；;|]|$)`, 'u');
    for (const quoteLine of inputLines) {
      const match = pattern.exec(quoteLine);
      if (!match) continue;
      const quote = match[0].replace(/^[ \t，,；;|]+/u, '').trim();
      let value = match[1].trim();
      if (field === 'purchaseDate') value = absoluteDates(value)[0] ?? '';
      if (field === 'amount') value = value.match(/(?:(?:CNY|RMB|人民币|¥|￥)[ \\t]*)?\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?[ \\t]*(?:元|CNY|RMB)?/u)?.[0].trim() ?? '';
      if (!value || EMPTY_VALUE.test(value) || value.length > FACT_LIMITS.value || quote.length > FACT_LIMITS.quote) continue;
      return { field, value, quote, source: 'receipt' };
    }
    return null;
  }

  function analyzeRules(rawInput, { now = new Date() } = {}) {
    const input = validateInput(rawInput);
    const receiptLines = lines(input.receiptText);
    const termsLines = lines(input.termsText);
    const candidates = Object.keys(LABELS).map((field) => labeledFact(field, receiptLines)).filter(Boolean);
    for (const [source, sourceLines] of [['terms', termsLines], ['receipt', receiptLines]]) {
      for (const quote of sourceLines) {
        if (quote.length > FACT_LIMITS.quote) continue;
        const value = explicitDeadlines(quote)[0];
        if (value) {
          candidates.push({ field: 'deadline', value, quote, source });
          break;
        }
      }
      if (candidates.some((fact) => fact.field === 'deadline')) break;
    }
    const seenPolicies = new Set();
    for (const [source, sourceLines] of [['terms', termsLines], ['receipt', receiptLines]]) {
      for (const quote of sourceLines) {
        if (seenPolicies.size >= FACT_LIMITS.policies) break;
        if (quote.length > FACT_LIMITS.value || seenPolicies.has(quote) ||
            !/退货|换货|退换|售后|保修|质保|退款|运费|承诺/u.test(quote)) continue;
        seenPolicies.add(quote);
        candidates.push({ field: 'policy', value: quote, quote, source });
      }
    }
    return buildAnalysis(input, validateFacts({ facts: candidates }, input), 'rules', now);
  }

  // 与 Node 版 publicConfig 完全一致的公开配置；规则模式下不涉及任何第三方。
  const PUBLIC_CONFIG = Object.freeze({
    app: 'buyproof', version: '0.1.0', mode: 'rules', configured: true,
    limits: { ...INPUT_LIMITS },
    privacy: { serverPersists: false, sendsToThirdParty: false, destination: null }
  });

  function jsonResponse(value, status = 200) {
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async function patchedFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    let path = url;
    try { path = new URL(url, location.href).pathname; } catch { /* 保持原样 */ }

    if (path === '/api/config') return jsonResponse(PUBLIC_CONFIG);

    if (path === '/api/analyze') {
      let payload;
      try { payload = JSON.parse((init && init.body) || '{}'); }
      catch { return jsonResponse({ error: { code: 'INVALID_JSON', message: '请求正文必须是有效的 UTF-8 JSON。', retryable: false } }, 400); }
      try {
        return jsonResponse(analyzeRules(payload));
      } catch (error) {
        if (error instanceof AppError) {
          return jsonResponse({ error: { code: error.code, message: error.message, retryable: error.retryable } }, error.status);
        }
        return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: '本地规则引擎无法完成本次整理，请稍后重试。', retryable: true } }, 500);
      }
    }

    // 其他路径一律交给浏览器原生处理（本站在 GitHub Pages 上只用静态资源）。
    return realFetch(input, init);
  };
})();

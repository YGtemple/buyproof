/* 买后有据 · 原生静态客户端。原文不自动提交、不自动持久化。 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const fields = {
    receiptText: { element: $('receipt-text'), counter: $('receipt-count'), label: '购买凭证' },
    termsText: { element: $('terms-text'), counter: $('terms-count'), label: '商家页面 / 条款' },
    situation: { element: $('situation'), counter: $('situation-count'), label: '遇到的问题' },
    desiredOutcome: { element: $('desired-outcome'), counter: $('outcome-count'), label: '希望如何解决' }
  };
  const defaults = { receiptText: 20000, termsText: 20000, situation: 2000, desiredOutcome: 1000 };
  const sourceNames = { receipt: '购买凭证', terms: '商家页面 / 条款' };
  const state = {
    config: null, configLoading: false, busy: false, controller: null,
    result: null, resultContext: null, input: null, stale: false, confirmed: new Set(),
    savedId: null, savedClean: false, createdAt: null, db: null, storageReady: false,
    records: [], action: null, actionBusy: false, toastTimer: null, sourceReturn: null
  };
  const factInputs = new Map();
  const dialogs = [$('privacy-dialog'), $('archive-dialog'), $('action-dialog')];

  function textElement(tag, text, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = text;
    return node;
  }
  function announce(message) { $('live-status').textContent = message; }
  function notify(message) {
    window.clearTimeout(state.toastTimer);
    $('toast').textContent = message;
    $('toast').hidden = false;
    state.toastTimer = window.setTimeout(() => { $('toast').hidden = true; }, 6500);
  }
  function setFormError(message) {
    $('form-error').textContent = message;
    $('form-error').hidden = !message;
  }
  function clearSourceContext() {
    state.sourceReturn = null;
    $('source-context').hidden = true;
    Object.values(fields).forEach((field) => field.element.classList.remove('is-source-target'));
  }
  function updateInputGuidance() {
    const required = Object.entries(fields).filter(([key]) => key !== 'termsText');
    const filled = required.filter(([, field]) => field.element.value.trim()).length;
    let message = filled === required.length ? '3 项必填内容已填写。检查无关隐私后，可提交整理。' :
      `已填写 ${filled} / 3 项必填内容；请补充${required.filter(([, field]) => !field.element.value.trim()).map(([, field]) => '「' + field.label + '」').join('、')}。`;
    if (state.busy) message = '材料已提交，正在等待结果；你可以取消等待。';
    else if (state.configLoading) message += ' 正在读取服务配置…';
    else if (!state.config || (state.config.mode === 'openai' && !state.config.configured)) message += ' 当前服务不可提交，请查看上方连接提示。';
    else if (state.config.mode === 'openai' && !$('ai-consent').checked) message += ' AI 模式还需勾选下方发送确认。';
    $('input-guidance').textContent = message;
  }
  function readInput() {
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.element.value]));
  }
  function hasMaterials() { return Object.values(fields).some((field) => field.element.value.length > 0); }
  function countInputs() {
    const limits = state.config?.limits || defaults;
    Object.entries(fields).forEach(([key, field]) => {
      const size = field.element.value.length;
      field.counter.textContent = `${size.toLocaleString('zh-CN')} / ${limits[key].toLocaleString('zh-CN')}`;
      field.counter.classList.toggle('is-near-limit', size > limits[key] * 0.9);
    });
  }
  function currentInputsMatch() {
    if (!state.input) return false;
    return Object.entries(fields).every(([key, field]) => field.element.value === state.input[key]);
  }
  function sourceText(input, source) { return source === 'receipt' ? input.receiptText : input.termsText; }

  // 不信任模型或本机记录中的 offset；重新查找逐字摘录及事实值。
  function referenceFor(fact, input) {
    const original = input && ['receipt', 'terms'].includes(fact?.source) ? sourceText(input, fact.source) : null;
    if (typeof original !== 'string' || typeof fact?.quote !== 'string' || typeof fact?.value !== 'string') {
      return { valid: false, offset: -1, line: null };
    }
    const quotedAtOffset = Number.isInteger(fact.offset) && fact.offset >= 0 &&
      original.slice(fact.offset, fact.offset + fact.quote.length) === fact.quote;
    const offset = quotedAtOffset ? fact.offset : original.indexOf(fact.quote);
    const valid = fact.quote.trim().length > 0 && fact.value.trim().length > 0 &&
      offset >= 0 && fact.quote.includes(fact.value);
    return { valid, offset, line: offset >= 0 ? original.slice(0, offset).split('\n').length : null };
  }
  function validateCurrentResult() {
    if (state.resultContext?.origin === 'archive') return validateResult(state.result, state.input);
    return validateAnalysisResult(state.result, state.input, state.resultContext?.config);
  }
  function invalidateResult(message) {
    if (!state.result) return;
    clearSourceContext();
    state.stale = true;
    state.savedClean = false;
    state.confirmed.clear();
    $('draft-confirm').checked = false;
    $('stale-banner').textContent = message;
  }
  function allReferencesValid() {
    try { return !!state.result && validateCurrentResult().facts.length > 0; }
    catch { return false; }
  }
  function allFactsConfirmed() {
    return allReferencesValid() && state.confirmed.size === state.result.facts.length &&
      state.result.facts.every((fact) => state.confirmed.has(fact.id));
  }
  function canProceed() {
    return !!state.result && !state.busy && !state.stale && currentInputsMatch() &&
      allFactsConfirmed() && $('draft-confirm').checked && $('draft-message').value.trim().length > 0 &&
      $('draft-message').value.length <= 20000;
  }
  function updateWorkflow() {
    let current = 0;
    if (state.result && !state.stale) current = allFactsConfirmed() ? 3 : 1;
    if (canProceed()) current = 4;
    ['step-input', 'step-facts', 'step-missing', 'step-draft', 'step-save'].forEach((id, index) => {
      const item = $(id);
      const missing = index === 2 && !!state.result?.missingItems.length && !state.stale;
      item.classList.toggle('is-current', current === index);
      item.classList.toggle('is-done', current > index && !missing);
      item.classList.toggle('is-attention', missing);
      if (missing) item.setAttribute('title', '仍有缺项；可以补齐后重新整理，也可以保留缺项留档。');
      else item.removeAttribute('title');
      if (current === index) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    });
  }
  function updateControls() {
    const aiConsentNeeded = state.config?.mode === 'openai' && state.config.configured;
    const configured = state.config && (state.config.mode === 'rules' || state.config.configured);
    $('analyze-button').disabled = !configured || state.configLoading || state.busy ||
      (aiConsentNeeded && !$('ai-consent').checked);
    $('ai-consent').disabled = state.busy;
    $('clear-button').disabled = state.busy || (!hasMaterials() && !state.result);
    $('archive-button').disabled = state.busy;
    $('draft-message').readOnly = state.busy || state.stale;
    $('draft-confirm').disabled = !allReferencesValid() || state.stale || state.busy || !$('draft-message').value.trim();
    const ready = canProceed();
    const saved = ready && state.savedClean;
    $('save-button').disabled = !ready || !state.storageReady || state.savedClean;
    $('export-json').disabled = !ready;
    $('export-markdown').disabled = !ready;
    $('delete-current').hidden = !state.savedId;
    $('delete-current').disabled = state.busy;
    $('stale-banner').hidden = !state.stale;
    $('save-button').textContent = saved ? '已确认并保存到本机 ✓' : '确认后保存到本机 ↓';
    document.querySelector('.record-actions').classList.toggle('is-ready', ready);
    let guidance = '先逐条核对事实，再确认沟通草稿。';
    if (state.result && !allFactsConfirmed()) guidance = `还需核对 ${Math.max(0, state.result.facts.length - state.confirmed.size)} 条事实。对照原文后勾选「已核对」。`;
    if (saved) guidance = '已保存到当前浏览器。你可以导出或删除此留档。';
    else if (state.stale) guidance = $('stale-banner').textContent;
    else if (state.result && !state.result.facts.length) guidance = '本次没有可验证事实，请补充原文后重新整理；当前不能确认、留档或导出。';
    else if (state.result && !allReferencesValid()) guidance = '结果未通过格式、服务模式或原文引用校验，不能确认或留档。请重新连接并整理。';
    else if (ready && !state.storageReady) guidance = '本机存储不可用；你仍可在隐私确认后导出。';
    else if (ready) guidance = `事实与草稿已确认${state.result?.missingItems.length ? `；${state.result.missingItems.length} 项缺项会一并保留` : ''}。可以留档或导出。`;
    else if (allFactsConfirmed()) guidance = '事实已核对，请阅读并确认沟通草稿。';
    $('save-guidance').textContent = guidance;
    if (state.result) {
      const source = state.result.source === 'rules' ? '本地演示，非AI分析' : 'AI 辅助分析';
      $('result-origin').textContent = state.resultContext?.origin === 'archive' ?
        `本机历史留档 · 原结果来源：${source} · 本次仅在本机恢复，未重新分析` : `结果来源：${source} · ${state.stale ? '材料已变更，需重新整理' : ready ? '已由你核对确认' : '待你逐条核对'}`;
      $('fact-progress').textContent = `${state.confirmed.size} / ${state.result.facts.length} 已核对`;
      $('check-facts').textContent = `事实 ${state.confirmed.size} / ${state.result.facts.length} 已核对`;
      $('check-draft').textContent = $('draft-confirm').checked ? '草稿已确认' : '草稿待确认';
      $('check-facts').classList.toggle('is-complete', allFactsConfirmed());
      $('check-draft').classList.toggle('is-complete', $('draft-confirm').checked && !state.stale);
      factInputs.forEach((control, id) => {
        control.disabled = state.busy || state.stale || !allReferencesValid();
        control.checked = state.confirmed.has(id);
        control.closest('.fact-item').classList.toggle('is-confirmed', control.checked);
      });
      $('review-status').textContent = state.busy ? '整理中' : state.stale ? '待重新整理' : saved ? '已留档' : ready ? '已确认' : '待你核验';
      $('review-status').classList.toggle('is-confirmed', ready);
    } else {
      $('review-status').textContent = state.busy ? '整理中' : hasMaterials() ? '输入中 · 尚未发送' : '等待材料';
      $('review-status').classList.remove('is-confirmed');
    }
    updateWorkflow();
    updateInputGuidance();
  }

  function validateConfig(data) {
    if (!data || data.app !== 'buyproof' || typeof data.version !== 'string' || !data.version ||
        !['rules', 'openai'].includes(data.mode) || typeof data.configured !== 'boolean' || !data.limits || !data.privacy ||
        data.privacy.serverPersists !== false || typeof data.privacy.sendsToThirdParty !== 'boolean' ||
        (data.mode === 'rules' && (data.privacy.sendsToThirdParty || data.privacy.destination !== null))) {
      throw new Error('服务配置格式无效，尚未发送任何材料。请重新连接。');
    }
    const limits = {};
    for (const key of Object.keys(fields)) {
      const limit = data.limits[key];
      if (!Number.isInteger(limit) || limit < 1 || limit > defaults[key]) {
        throw new Error('服务返回的输入长度限制无效，请重新连接。');
      }
      limits[key] = limit;
    }
    if (data.mode === 'openai' && data.configured &&
        (data.privacy.sendsToThirdParty !== true || typeof data.privacy.destination !== 'string' ||
        !data.privacy.destination.trim() || data.privacy.destination.length > 500)) {
      throw new Error('AI 服务缺少明确的材料接收方，暂时无法提交。');
    }
    return { ...data, limits };
  }
  async function loadConfig() {
    if (state.configLoading) return;
    state.configLoading = true;
    state.config = null;
    if (state.resultContext?.origin !== 'archive') {
      invalidateResult('分析服务配置已重新读取。请重新整理，或从「本机留档」打开已经保存的记录。');
    }
    $('ai-consent').checked = false;
    $('ai-consent-row').hidden = true;
    $('mode-label').textContent = '正在读取整理模式…';
    document.querySelector('.mode-status').className = 'mode-status';
    $('service-banner').hidden = true;
    $('config-retry').hidden = true;
    updateControls();
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/api/config', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error('暂时无法读取服务配置。请确认服务已启动，再重新连接。');
      state.config = validateConfig(await response.json());
      Object.entries(fields).forEach(([key, field]) => { field.element.maxLength = state.config.limits[key]; });
      const ai = state.config.mode === 'openai';
      $('mode-help').textContent = ai ? '当前为 AI 辅助整理。四项内容提交到当前服务，仅凭证与条款转发给模型提取事实；问题与诉求两个字段不转发给模型，由当前服务生成草稿。发送前需勾选确认，结果仍需逐条核对。' : '当前为规则演示（非 AI），仅识别原文中的明确标签和条款，不理解图片或复杂表述。';
      $('receipt-format').hidden = ai;
      $('mode-label').textContent = ai ? (state.config.configured ? 'AI 辅助整理 · 提交后分析' : 'AI 服务尚未配置') : '本地演示，非AI分析';
      document.querySelector('.mode-status').classList.add(ai && !state.config.configured ? 'is-error' : 'is-ready');
      if (ai && state.config.configured) {
        const destination = state.config.privacy.destination;
        $('ai-consent-label').textContent = `我同意将 4 个文本框的内容提交到当前服务，并仅将「购买凭证」「商家页面 / 条款」的原文转发至 ${destination} 提取事实。`;
        $('ai-consent-row').hidden = false;
        $('submission-privacy').textContent = '发送范围：勾选并点击提交后，4 个文本框的内容均发送到当前服务；仅「购买凭证」「商家页面 / 条款」的原文转发至上述模型接收方。「遇到了什么问题」「希望如何解决」两个字段不转发给模型，由当前服务用于生成沟通草稿。当前服务默认不保存原文。';
        $('privacy-mode-detail').textContent = `当前为 AI 模式。只有勾选同意并提交，4 个文本框的内容才会发送到当前服务；其中仅「购买凭证」「商家页面 / 条款」的原文转发至 ${destination} 提取事实。「遇到了什么问题」「希望如何解决」两个字段不转发给模型，由当前服务用于生成沟通草稿。当前服务默认不保存原文；第三方的数据处理规则请另行核对。`;
      } else if (ai) {
        $('service-banner').hidden = false;
        $('service-message').textContent = 'AI 服务尚未配置，当前不会提交材料或转发至模型。请由服务维护者完成配置后重新连接。';
        $('config-retry').hidden = false;
        $('submission-privacy').textContent = 'AI 服务尚未配置，4 个文本框的内容当前均不会提交到当前服务，也不会转发至模型。';
        $('privacy-mode-detail').textContent = '当前 AI 服务尚未配置，4 个文本框的内容均不会提交到当前服务，也不会转发至模型。';
      } else {
        $('submission-privacy').textContent = '发送范围：上方 4 个文本框中所填的全部内容。点击提交后，仅发送至当前服务执行规则整理（非 AI），不发往第三方模型；服务端默认不保存原文。';
        $('privacy-mode-detail').textContent = '当前为本地规则演示，非 AI 分析。点击提交会将材料发送到当前服务执行规则整理，不会发送至第三方模型。';
      }
    } catch (error) {
      state.config = null;
      $('mode-label').textContent = '整理服务未连接';
      $('mode-help').textContent = '暂未读到服务配置。你可以先填写材料；重新连接成功后再提交，当前不会发送材料。';
      document.querySelector('.mode-status').classList.add('is-error');
      $('service-banner').hidden = false;
      $('service-message').textContent = (error.name === 'AbortError' ? '连接服务超时，尚未发送材料。请重新连接。' :
        error instanceof SyntaxError ? '服务配置无法读取，尚未发送材料。请重新连接。' : error.message) + ' 可在此页面继续使用本机留档。';
      $('config-retry').hidden = false;
      $('privacy-mode-detail').textContent = '服务配置尚未读取成功，提交分析暂不可用；此页面中的本机留档仍可打开、编辑草稿、保存或导出。';
    } finally {
      window.clearTimeout(timeout);
      state.configLoading = false;
      countInputs();
      updateControls();
      if (state.records.length) renderArchive();
    }
  }

  function validateResult(data, input) {
    const validString = (value, max) => typeof value === 'string' && value.length <= max;
    const fieldLimits = { product: 1, merchant: 1, orderNumber: 1, purchaseDate: 1, amount: 1, deadline: 1, policy: 3 };
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.schemaVersion !== 1 ||
        !['rules', 'openai'].includes(data.source) || data.isAI !== (data.source === 'openai') ||
        !validString(data.generatedAt, 100) || !data.generatedAt.trim() ||
        !Array.isArray(data.facts) || data.facts.length > 12 ||
        !Array.isArray(data.missingItems) || data.missingItems.length > 100 ||
        !data.missingItems.every((item) => validString(item, 4000) && item.trim()) ||
        !validString(data.draftMessage, 20000) || !data.draftMessage.trim() ||
        !validString(data.notice, 10000) || !data.notice.trim() ||
        !input || typeof input !== 'object' || Array.isArray(input) ||
        !Object.keys(fields).every((key) => validString(input[key], defaults[key]) && (key === 'termsText' || input[key].trim()))) {
      throw new Error('返回结果缺少必要字段或格式无效。本次结果未采用，请重新提交；没有使用模板替代。');
    }
    if (data.source === 'openai' && !data.facts.length) {
      throw new Error('AI 结果没有可验证事实，本次结果未采用。请检查材料后重新提交；没有使用模板替代。');
    }
    const ids = new Set();
    const counts = new Map();
    const facts = [];
    for (const fact of data.facts) {
      if (!fact || typeof fact !== 'object' || Array.isArray(fact) ||
          !validString(fact.id, 200) || !fact.id.trim() || ids.has(fact.id) ||
          !validString(fact.field, 200) || !Object.hasOwn(fieldLimits, fact.field) ||
          !validString(fact.label, 500) || !fact.label.trim() ||
          !validString(fact.value, 20000) || !fact.value.trim() ||
          !validString(fact.quote, 20000) || !fact.quote.trim() ||
          !['receipt', 'terms'].includes(fact.source) ||
          !Number.isSafeInteger(fact.offset) || fact.offset < 0 ||
          !Number.isSafeInteger(fact.length) || fact.length !== fact.quote.length) {
        throw new Error('返回的事实结构或字段无效。本次结果未采用，请重新提交；没有使用模板替代。');
      }
      const count = (counts.get(fact.field) || 0) + 1;
      if (count > fieldLimits[fact.field]) {
        throw new Error('返回的同类事实超过允许数量（普通字段最多一条、政策最多三条）。本次结果未采用，请重新提交。');
      }
      const reference = referenceFor(fact, input);
      if (!reference.valid) {
        throw new Error('返回的事实摘录未逐字匹配所标原文，或事实值不是摘录的逐字子串。本次结果未采用，不能确认或留档；没有使用模板替代。');
      }
      ids.add(fact.id);
      counts.set(fact.field, count);
      facts.push({ id: fact.id, field: fact.field, label: fact.label, value: fact.value,
        quote: fact.quote, source: fact.source, offset: reference.offset, length: fact.quote.length });
    }
    // 所有入口共用严格校验；只保留合同字段，并重新定位逐字引用。
    return {
      schemaVersion: 1, source: data.source, isAI: data.isAI, generatedAt: data.generatedAt,
      facts, missingItems: [...data.missingItems], draftMessage: data.draftMessage, notice: data.notice
    };
  }
  function validateAnalysisResult(data, input, requestConfig) {
    if (!requestConfig || state.configLoading || state.config !== requestConfig || data?.source !== requestConfig.mode) {
      throw new Error('结果来源与本次请求的服务配置不一致，或配置已更新、尚未就绪。本次结果未采用，不能确认或留档；没有使用模板替代。请重新连接后再试。');
    }
    return validateResult(data, input);
  }
  function setBusy(busy) {
    state.busy = busy;
    Object.values(fields).forEach((field) => { field.element.readOnly = busy; });
    $('analyze-label').textContent = busy ? '正在整理材料…' : '提交材料并整理';
    document.querySelector('#analyze-button .spinner').hidden = !busy;
    document.querySelector('#analyze-button .button-arrow').hidden = busy;
    $('cancel-button').hidden = !busy;
    $('loading-state').hidden = !busy;
    $('empty-state').hidden = busy || !!state.result;
    $('results').hidden = busy || !state.result;
    $('review').setAttribute('aria-busy', String(busy));
    updateControls();
  }
  async function submitAnalysis(event) {
    event.preventDefault();
    if (state.busy || state.configLoading || !state.config) return;
    const requestConfig = state.config;
    if (!$('analyze-form').reportValidity()) return;
    if (requestConfig.mode === 'openai' && !requestConfig.configured) return;
    if (requestConfig.mode === 'openai' && !$('ai-consent').checked) {
      setFormError('请先阅读并勾选发送确认：四项内容提交到当前服务，仅购买凭证和商家条款转发至所列模型接收方。');
      $('ai-consent').focus();
      return;
    }
    const input = readInput();
    for (const [key, value] of Object.entries(input)) {
      if (value.length > requestConfig.limits[key] || (key !== 'termsText' && !value.trim())) {
        setFormError(`请检查「${fields[key].label}」是否为空或超过长度限制。`);
        fields[key].element.focus();
        return;
      }
    }
    setFormError('');
    invalidateResult('已启动新的整理，旧结果不能继续确认、保存或导出。请等待新结果，或重新打开已有留档。');
    const controller = new AbortController();
    state.controller = controller;
    let timedOut = false;
    const timeout = window.setTimeout(() => { timedOut = true; controller.abort(); }, 90000);
    setBusy(true);
    $('loading-title').textContent = requestConfig.mode === 'rules' ? '正在执行规则整理（非 AI）…' : '正在提取凭证与条款中的事实…';
    announce('材料已明确提交，正在整理。');
    try {
      const response = await fetch('/api/analyze', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal: controller.signal
      });
      let data;
      try { data = await response.json(); }
      catch { throw new Error('服务返回了无法读取的内容。本次结果未采用，请稍后重试。'); }
      if (!response.ok) {
        const detail = typeof data?.error === 'string' ? data.error :
          typeof data?.error?.message === 'string' ? data.error.message : typeof data?.message === 'string' ? data.message : '';
        throw new Error(`整理未完成（${response.status}）。${detail ? detail.slice(0, 500) : '请稍后重试，或检查材料是否完整。'}`);
      }
      const result = validateAnalysisResult(data, input, requestConfig);
      if (!Object.entries(fields).every(([key, field]) => field.element.value === input[key])) {
        throw new Error('材料在整理期间发生变化，本次结果已丢弃。请用更新后的材料重新提交。');
      }
      state.result = result;
      state.resultContext = { origin: 'analysis', config: requestConfig };
      state.input = input;
      state.stale = false;
      state.savedId = null;
      state.createdAt = null;
      state.savedClean = false;
      state.confirmed.clear();
      $('draft-confirm').checked = false;
      renderResult(result, input, result.draftMessage);
      announce(`整理完成，${result.facts.length} 条事实、${result.missingItems.length} 项缺失材料，等待你核验。`);
    } catch (error) {
      const message = error.name === 'AbortError' ?
        (timedOut ? '整理超时。服务可能已经接收材料，本次没有采用新结果；请稍后手动重试。' : '已停止等待结果。服务可能已经接收材料；本次没有采用新结果。') :
        error instanceof TypeError ? '网络连接失败，未取得可用结果。请检查连接后手动重试。' : error.message;
      setFormError(message);
      announce(message);
    } finally {
      window.clearTimeout(timeout);
      state.controller = null;
      setBusy(false);
      if (state.result && !state.stale) {
        $('review-title').setAttribute('tabindex', '-1');
        $('review-title').focus({ preventScroll: true });
        if (window.matchMedia('(max-width: 800px)').matches) $('review').scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
      }
    }
  }

  function renderResult(result, input, draft) {
    clearSourceContext();
    $('result-notice').textContent = result.notice;
    $('result-notice').hidden = !result.notice;
    $('facts-list').replaceChildren();
    factInputs.clear();
    if (!result.facts.length) $('facts-list').append(textElement('p', '本次没有可核对的事实。请补充购买凭证后重新整理，当前不能确认为已核验留档。', 'reference-warning'));
    result.facts.forEach((fact, index) => {
      const reference = referenceFor(fact, input);
      const item = textElement('article', '', 'fact-item');
      item.id = `fact-item-${index}`;
      const top = textElement('div', '', 'fact-topline');
      const value = textElement('div', '', 'fact-content');
      value.append(textElement('p', fact.label || fact.field, 'fact-label'), textElement('p', fact.value, 'fact-value'));
      const label = textElement('label', '', 'check-row fact-confirm');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.id = `fact-confirm-${index}`;
      checkbox.disabled = !reference.valid;
      checkbox.setAttribute('aria-label', `已与原文核对：${fact.label || fact.field}`);
      label.append(checkbox, textElement('span', '已核对'));
      checkbox.addEventListener('change', () => {
        if (checkbox.checked && allReferencesValid() && currentInputsMatch() && !state.busy && !state.stale) state.confirmed.add(fact.id);
        else state.confirmed.delete(fact.id);
        state.savedClean = false;
        updateControls();
      });
      factInputs.set(fact.id, checkbox);
      top.append(value, label);
      item.append(top);
      const details = textElement('details', '', 'fact-source');
      details.open = true;
      const sourceLabel = reference.offset >= 0 ? `${sourceNames[fact.source]} · 第 ${reference.line} 行` : `${sourceNames[fact.source]} · 未匹配`;
      details.append(textElement('summary', `原文依据 · ${sourceLabel}`));
      const quote = textElement('blockquote', '', 'source-excerpt');
      const valueAt = fact.quote.indexOf(fact.value);
      if (valueAt >= 0) quote.append(document.createTextNode(fact.quote.slice(0, valueAt)),
        textElement('mark', fact.value), document.createTextNode(fact.quote.slice(valueAt + fact.value.length)));
      else quote.textContent = fact.quote;
      details.append(quote);
      if (reference.valid) {
        const locate = textElement('button', `定位到${sourceNames[fact.source]}第 ${reference.line} 行 ↗`, 'text-button source-locator');
        locate.type = 'button';
        locate.addEventListener('click', () => {
          if (state.stale || !currentInputsMatch()) { notify('材料已更新，请重新整理后定位。'); return; }
          clearSourceContext();
          state.sourceReturn = { item, control: checkbox };
          const field = fact.source === 'receipt' ? fields.receiptText.element : fields.termsText.element;
          field.classList.add('is-source-target');
          field.insertAdjacentElement('afterend', $('source-context'));
          $('source-context-label').textContent = `已选中「${fact.label || fact.field}」的原文摘录 · 第 ${reference.line} 行`;
          $('source-context').hidden = false;
          field.focus({ preventScroll: true });
          field.setSelectionRange(reference.offset, reference.offset + fact.quote.length);
          const lineHeight = Number.parseFloat(getComputedStyle(field).lineHeight) || 24;
          field.scrollTop = Math.max(0, (reference.line - 2) * lineHeight);
          field.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
          announce(`已选中${sourceNames[fact.source]}第 ${reference.line} 行的对应摘录。`);
        });
        details.append(locate);
      } else {
        details.open = true;
        details.append(textElement('p', '此摘录未逐字匹配原文，或事实值不在摘录中。无法确认或保存为已核验事实，请补充原文后重新整理。', 'reference-warning'));
      }
      item.append(details);
      $('facts-list').append(item);
    });
    $('missing-list').replaceChildren();
    $('missing-count').textContent = result.missingItems.length ? `${result.missingItems.length} 项待补充` : '仍需自行检查';
    if (result.missingItems.length) result.missingItems.forEach((item) => $('missing-list').append(textElement('li', item)));
    else $('missing-list').append(textElement('li', '返回结果未列出缺项，仍请自行检查材料是否完整。', 'no-missing'));
    $('missing-help').hidden = !result.missingItems.length;
    $('draft-message').value = draft;
    $('results').hidden = false;
    $('empty-state').hidden = true;
    updateControls();
  }

  function storageFailure() {
    state.storageReady = false;
    $('storage-note').textContent = '此浏览器的 IndexedDB 当前不可用，材料尚未保存。可核对后导出文件自行保管。';
    updateControls();
  }
  async function initStorage() {
    try {
      if (!window.indexedDB) throw new Error('IndexedDB unavailable');
      state.db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('buyproof-local', 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains('records')) request.result.createObjectStore('records', { keyPath: 'id' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('storage blocked'));
      });
      state.db.onversionchange = () => { state.db.close(); storageFailure(); };
      state.storageReady = true;
      await refreshRecords();
      updateControls();
    } catch { storageFailure(); }
  }
  function storageTransaction(mode, operation) {
    return new Promise((resolve, reject) => {
      if (!state.db || !state.storageReady) { reject(new Error('storage unavailable')); return; }
      let result;
      try {
        const transaction = state.db.transaction('records', mode);
        const request = operation(transaction.objectStore('records'));
        request.onsuccess = () => { result = request.result; };
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(transaction.error || new Error('storage error'));
        transaction.onabort = () => reject(transaction.error || new Error('storage aborted'));
      } catch (error) { reject(error); }
    });
  }
  function updateRecords(records) {
    state.records = records.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
    $('archive-count').textContent = String(records.length);
    $('archive-total').textContent = String(records.length);
    renderArchive();
  }
  async function refreshRecords() {
    updateRecords(await storageTransaction('readonly', (store) => store.getAll()));
  }
  function checkedRecord(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record) || record.version !== 1 || record.app !== 'buyproof' ||
        typeof record.id !== 'string' || !record.id.trim() || record.id.length > 200 ||
        !['createdAt', 'updatedAt', 'savedAt'].every((key) => typeof record[key] === 'string' && record[key].trim() && record[key].length <= 100) ||
        typeof record.draftMessage !== 'string' || record.draftMessage.length > 20000 || !record.draftMessage.trim() ||
        !record.confirmations || typeof record.confirmations !== 'object' || Array.isArray(record.confirmations) ||
        record.confirmations.draft !== true || !Array.isArray(record.confirmations.facts)) throw new Error('record invalid');
    const result = validateResult(record.result, record.input);
    const confirmed = record.confirmations.facts;
    if (!result.facts.length || confirmed.length !== result.facts.length ||
        new Set(confirmed).size !== confirmed.length || !confirmed.every((id) => typeof id === 'string') ||
        !result.facts.every((fact) => confirmed.includes(fact.id))) throw new Error('reference invalid');
    return { ...record, result };
  }
  function readableSavedAt(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '保存时间未知' : date.toLocaleString('zh-CN', { hour12: false });
  }
  function renderArchive() {
    $('archive-list').replaceChildren();
    if (!state.storageReady) {
      $('archive-list').append(textElement('p', '本机存储不可用，无法读取或保存留档。当前没有声称保存成功的记录。', 'archive-empty'));
      return;
    }
    if (!state.records.length) {
      $('archive-list').append(textElement('p', '这里还没有留档。核对事实与草稿后，可保存第一份材料。', 'archive-empty'));
      return;
    }
    state.records.forEach((raw) => {
      let record = null;
      try { record = checkedRecord(raw); } catch { /* 损坏或被修改的记录只允许删除。 */ }
      const item = textElement('article', '', 'archive-list-item');
      const title = record ? record.input.situation.trim().slice(0, 65) : '记录校验未通过';
      item.append(textElement('h3', title));
      const mode = record ? (record.result.source === 'rules' ? '历史来源：本地演示，非AI分析' : '历史来源：AI 辅助分析') :
        '版本、结果格式、原文引用或确认集校验未通过，无法作为已确认记录打开';
      item.append(textElement('p', `${readableSavedAt(raw.savedAt)} · ${mode}`, 'archive-meta'));
      const actions = textElement('div', '', 'archive-item-actions');
      const open = textElement('button', '打开留档 ↗', 'text-button');
      open.type = 'button';
      open.disabled = !record;
      open.addEventListener('click', () => requestOpenRecord(record));
      const remove = textElement('button', '删除', 'text-button danger-text');
      remove.type = 'button';
      remove.setAttribute('aria-label', `删除留档：${title}`);
      remove.addEventListener('click', () => requestDelete(raw.id));
      actions.append(open, remove);
      item.append(actions);
      $('archive-list').append(item);
    });
  }
  function openRecord(record) {
    let valid;
    try { valid = checkedRecord(record); }
    catch { notify('此留档未通过版本、结果格式、原文引用或确认集校验，无法作为已确认结果打开。'); return; }
    Object.entries(fields).forEach(([key, field]) => { field.element.value = valid.input[key]; });
    state.result = valid.result;
    state.resultContext = { origin: 'archive' };
    state.input = { ...valid.input };
    state.stale = false;
    state.savedId = valid.id;
    state.createdAt = valid.createdAt || valid.savedAt;
    state.savedClean = true;
    state.confirmed = new Set(valid.result.facts.map((fact) => fact.id));
    $('ai-consent').checked = false;
    $('draft-confirm').checked = true;
    setFormError('');
    renderResult(valid.result, valid.input, valid.draftMessage);
    countInputs();
    updateControls();
    $('archive-dialog').close();
    $('review-title').setAttribute('tabindex', '-1');
    $('review-title').focus({ preventScroll: true });
    $('review').scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
    notify('已打开本机留档，并重新校验原文引用。没有发送材料。');
  }
  function requestOpenRecord(record) {
    if (hasMaterials() && !state.savedClean) {
      openAction({ title: '打开这份本机留档？', description: '当前工作区的未留档内容将被替换。请先保存或导出需要保留的内容。',
        confirmLabel: '打开留档', privacy: false, callback: () => { openRecord(record); } });
    } else openRecord(record);
  }
  function recordPayload() {
    if (!canProceed()) throw new Error('请先核对事实与草稿，再保存或导出。');
    const now = new Date().toISOString();
    const result = validateCurrentResult();
    return {
      version: 1, app: 'buyproof', id: state.savedId || (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `record-${Date.now()}-${Math.random().toString(36).slice(2)}`),
      createdAt: state.createdAt || now, updatedAt: now, savedAt: now, input: { ...state.input }, result,
      draftMessage: $('draft-message').value,
      confirmations: { facts: state.result.facts.map((fact) => fact.id), draft: true },
      privacyReminder: '请遮盖无关的姓名、手机号、地址、订单号等隐私；此资料不构成法律建议，未发送商家。'
    };
  }
  function requestSave() {
    if (!canProceed() || !state.storageReady) return;
    openAction({ title: '把这份资料保存到本机？',
      description: '留档将包含原始材料、核验结果与沟通草稿，保存在当前浏览器的 IndexedDB。请先检查无关隐私；共用设备上的其他使用者可能查看。',
      confirmLabel: '确认并保存到本机', privacy: true, callback: async () => {
        const record = recordPayload();
        try { await storageTransaction('readwrite', (store) => store.put(record)); }
        catch { throw new Error('本机写入失败，资料尚未保存。请检查浏览器存储空间，或返回后导出。'); }
        state.savedId = record.id;
        state.createdAt = record.createdAt;
        state.savedClean = true;
        updateControls();
        try { await refreshRecords(); } catch { notify('资料已写入，但留档列表刷新失败，请重新打开页面检查。'); return; }
        notify('已确认并保存到当前浏览器，可随时打开、导出或删除。');
      } });
  }
  function requestDelete(id) {
    openAction({ title: '删除这份本机留档？',
      description: '删除后无法从这里恢复。当前工作区的材料仍保留，可另行清空；已经下载的文件需由你自行删除。',
      confirmLabel: '确认删除留档', privacy: false, danger: true, callback: async () => {
        try { await storageTransaction('readwrite', (store) => store.delete(id)); }
        catch { throw new Error('删除失败，尚未确认移除这份留档。请检查浏览器存储后重试。'); }
        if (state.savedId === id) {
          state.savedId = null;
          state.savedClean = false;
          state.confirmed.clear();
          $('draft-confirm').checked = false;
        }
        updateRecords(state.records.filter((record) => record.id !== id));
        updateControls();
        let refreshed = true;
        try { await refreshRecords(); } catch { refreshed = false; }
        notify(refreshed ? '这份留档已从当前浏览器删除。' : '这份留档已从当前浏览器删除，但列表刷新失败；已从当前列表移除，请稍后重新打开本机留档检查。');
        if ($('archive-dialog').open) window.setTimeout(() => $('archive-dialog').querySelector('.close-button').focus(), 0);
      } });
  }

  // 将所有用户及模型文本放入动态长度的代码围栏，避免 Markdown 执行 HTML、链接或图片。
  function fenced(value) {
    const text = String(value);
    const runs = text.match(/`+/g) || [];
    const length = Math.max(3, ...runs.map((run) => run.length + 1));
    const fence = '`'.repeat(length);
    return `${fence}text\n${text}\n${fence}\n`;
  }
  function toMarkdown(record) {
    const { result, input } = record;
    const output = ['# 买后有据 · 已确认资料\n', '此文件由用户核对后导出；未发送商家，不构成法律建议，不判断法定权利或计算售后期限。\n',
      `结果来源：${result.source === 'rules' ? '本地演示，非AI分析' : 'AI 辅助分析'}\n`,
      '## 原始材料\n', '### 购买凭证\n', fenced(input.receiptText), '### 商家页面 / 条款\n', fenced(input.termsText || '未提供'),
      '### 用户描述的问题\n', fenced(input.situation), '### 用户希望的解决方式\n', fenced(input.desiredOutcome), '## 已核对的事实\n'];
    result.facts.forEach((fact, index) => {
      const ref = referenceFor(fact, input);
      output.push(`### 事实 ${index + 1}\n`, fenced(`${fact.label || fact.field}：${fact.value}`),
        `来源：${sourceNames[fact.source]}，第 ${ref.line} 行；原文摘录：\n`, fenced(fact.quote));
    });
    output.push('## 仍缺的材料\n', fenced(result.missingItems.length ? result.missingItems.join('\n') : '返回结果未列出缺项，仍需自行核对。'),
      '## 已核对的沟通草稿\n', fenced(record.draftMessage), '## 服务提示\n', fenced(result.notice),
      '## 记录信息\n', fenced(`分析结果生成标记：${result.generatedAt}\n用户导出标记：${record.savedAt}`),
      '保管提醒：文件包含原始材料，请遮盖无关隐私并妥善保管。删除浏览器留档不会删除此文件。\n');
    return output.join('\n');
  }
  function requestExport(format) {
    if (!canProceed()) return;
    openAction({ title: `导出 ${format === 'json' ? 'JSON' : 'Markdown'} 文件？`,
      description: '导出文件包含原始材料、已核验事实与沟通草稿。请先遮盖无关隐私，下载后妥善保管。删除本机留档不会删除已下载的文件。',
      confirmLabel: '确认隐私并导出', privacy: true, callback: () => {
        const record = recordPayload();
        const content = format === 'json' ? JSON.stringify(record, null, 2) : toMarkdown(record);
        const blob = new Blob([content], { type: format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `buyproof-${new Date().toISOString().replace(/[:.]/g, '-')}.${format === 'json' ? 'json' : 'md'}`;
        anchor.hidden = true;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 30000);
        notify('已发起文件下载。请检查下载目录并妥善保管。');
      } });
  }

  function openAction(action) {
    if (state.actionBusy) return;
    state.action = action;
    $('action-kicker').textContent = action.privacy ? '保存 / 导出前的隐私检查' : '请你确认';
    $('action-title').textContent = action.title;
    $('action-description').textContent = action.description;
    $('action-summary').replaceChildren();
    $('action-summary').hidden = !action.privacy;
    if (action.privacy && state.result) {
      const summary = [
        ['包含内容', '购买凭证、商家条款、问题与诉求原文，及核验结果和沟通草稿'],
        ['核对状态', `${state.confirmed.size} 条事实已核对 · 草稿已确认`],
        ['材料缺项', state.result.missingItems.length ? `${state.result.missingItems.length} 项待补充，会原样保留` : '结果未列出缺项，仍需自行检查']
      ];
      summary.forEach(([label, value]) => {
        const row = document.createElement('div');
        row.append(textElement('dt', label), textElement('dd', value));
        $('action-summary').append(row);
      });
    }
    $('privacy-confirm-row').hidden = !action.privacy;
    $('privacy-confirm').checked = false;
    $('action-confirm').textContent = action.confirmLabel;
    $('action-confirm').disabled = !!action.privacy;
    $('action-confirm').classList.toggle('button-danger', !!action.danger);
    $('action-cancel').textContent = action.privacy ? '返回检查' : '取消';
    $('action-dialog').showModal();
    $('action-cancel').focus();
  }
  async function performAction() {
    if (!state.action || state.actionBusy || (state.action.privacy && !$('privacy-confirm').checked)) return;
    state.actionBusy = true;
    $('action-confirm').disabled = true;
    $('action-cancel').disabled = true;
    const action = state.action;
    $('action-confirm').textContent = '处理中…';
    try {
      await action.callback();
      $('action-dialog').close();
      state.action = null;
    } catch (error) {
      $('action-description').textContent = error.message || '操作未完成，请返回后重试。';
      announce($('action-description').textContent);
      $('action-confirm').textContent = '重试';
    } finally {
      state.actionBusy = false;
      $('action-cancel').disabled = false;
      $('action-confirm').disabled = !!state.action?.privacy && !$('privacy-confirm').checked;
    }
  }
  function clearWorkspace() {
    clearSourceContext();
    Object.values(fields).forEach((field) => { field.element.value = ''; });
    state.result = null;
    state.resultContext = null;
    state.input = null;
    state.stale = false;
    state.confirmed.clear();
    state.savedId = null;
    state.createdAt = null;
    state.savedClean = false;
    factInputs.clear();
    $('draft-message').value = '';
    $('draft-confirm').checked = false;
    $('ai-consent').checked = false;
    $('facts-list').replaceChildren();
    $('missing-list').replaceChildren();
    $('results').hidden = true;
    $('empty-state').hidden = false;
    setFormError('');
    countInputs();
    updateControls();
    window.setTimeout(() => fields.receiptText.element.focus(), 0);
    notify('本次工作区已清空。已保存的留档可在「本机留档」中管理。');
  }

  Object.values(fields).forEach((field) => field.element.addEventListener('input', () => {
    if (state.busy) state.controller?.abort();
    $('ai-consent').checked = false;
    setFormError('');
    invalidateResult('材料已更新。请重新提交整理，再核验这份结果。');
    countInputs();
    updateControls();
  }));
  $('source-return').addEventListener('click', () => {
    const target = state.sourceReturn;
    if (!target || state.stale) return;
    target.control.focus({ preventScroll: true });
    target.item.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' });
    announce('已返回对应事实，请核对后确认。');
  });
  $('analyze-form').addEventListener('submit', submitAnalysis);
  $('ai-consent').addEventListener('change', updateControls);
  $('config-retry').addEventListener('click', loadConfig);
  $('cancel-button').addEventListener('click', () => state.controller?.abort());
  $('draft-message').addEventListener('input', () => {
    $('draft-confirm').checked = false;
    state.savedClean = false;
    updateControls();
  });
  $('draft-confirm').addEventListener('change', () => { state.savedClean = false; updateControls(); });
  $('save-button').addEventListener('click', requestSave);
  $('export-json').addEventListener('click', () => requestExport('json'));
  $('export-markdown').addEventListener('click', () => requestExport('markdown'));
  $('delete-current').addEventListener('click', () => requestDelete(state.savedId));
  $('clear-button').addEventListener('click', () => openAction({ title: '清空本次工作区？',
    description: '当前输入、整理结果与草稿将从工作区移除。已保存在本机的留档仍可从「本机留档」打开；如需删除留档，请单独删除。',
    confirmLabel: '清空本次', privacy: false, callback: clearWorkspace }));
  $('privacy-button').addEventListener('click', () => $('privacy-dialog').showModal());
  $('archive-button').addEventListener('click', async () => {
    if (state.storageReady) {
      try { await refreshRecords(); } catch { storageFailure(); }
    }
    renderArchive();
    $('archive-dialog').showModal();
  });
  document.querySelectorAll('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => button.closest('dialog').close()));
  $('action-cancel').addEventListener('click', () => { if (!state.actionBusy) $('action-dialog').close(); });
  $('privacy-confirm').addEventListener('change', () => { $('action-confirm').disabled = state.actionBusy || (state.action?.privacy && !$('privacy-confirm').checked); });
  $('action-confirm').addEventListener('click', performAction);
  $('action-dialog').addEventListener('cancel', (event) => { if (state.actionBusy) event.preventDefault(); });
  $('action-dialog').addEventListener('close', () => { state.action = null; });
  dialogs.forEach((dialog) => dialog.addEventListener('click', (event) => {
    if (event.target !== dialog || (dialog.id === 'action-dialog' && state.actionBusy)) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  }));

  countInputs();
  updateControls();
  void loadConfig();
  void initStorage();
})();

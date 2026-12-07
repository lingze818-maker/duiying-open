/**
 * 对影会话页。压缩采纳的纯函数放在最前面，node 可以直接 require。
 */
(function () {
  "use strict";

  function planAdoption(localMessages, result) {
    if (!result || !Array.isArray(result.history)) return null;
    var dropped = result.dropped;
    if (typeof dropped !== "number" || dropped < 0 || !result.history.length) return null;
    var seq = [];
    for (var i = 0; i < localMessages.length; i++) {
      var role = localMessages[i].role;
      if (role === "user" || role === "assistant") seq.push(i);
    }
    if (dropped >= seq.length) return null;
    var kept = seq.slice(dropped);
    if (kept.length !== result.history.length) return null;
    for (var k = 0; k < kept.length; k++) {
      var mine = localMessages[kept[k]];
      var theirs = result.history[k];
      if (!theirs || mine.role !== theirs.role || (mine.content || "") !== (theirs.content || "")) {
        return null;
      }
    }
    var headHosts = [];
    for (var j = 0; j < kept[0]; j++) {
      if (localMessages[j].role === "host") headHosts.push(localMessages[j]);
    }
    return { firstKeptIndex: kept[0], headHosts: headHosts, dropped: dropped };
  }

  function applyAdoption(localMessages, plan) {
    if (!plan) return localMessages;
    var rest = localMessages.slice(plan.firstKeptIndex);
    localMessages.splice.apply(
      localMessages,
      [0, localMessages.length].concat(plan.headHosts, rest)
    );
    return localMessages;
  }

  function digestView(digest) {
    var text = String(digest || "");
    var startTag = "<!-- duiying-digest:start -->";
    var start = text.indexOf(startTag);
    var end = text.indexOf("<!-- duiying-digest:end -->", start + 1);
    if (start < 0 || end < 0) return null;
    var parts = text.slice(start + startTag.length, end).trim().split("\n\n");
    if (parts.length < 4) return null;
    var ref = parts[parts.length - 1];
    if (ref.indexOf("> 原文归档：") !== 0) return null;
    return {
      body: parts.slice(2, parts.length - 1).join("\n\n"),
      ref: ref.slice("> 原文归档：".length),
    };
  }

  function compressionToAdopt(mode, meta, adoptedId) {
    var dc = meta && meta.dialog_compression;
    if (mode !== "dev" || !dc) return null;
    var id = dc.archive && dc.archive.event_id ? dc.archive.event_id : null;
    return id === adoptedId ? null : { id: id, result: dc };
  }

  if (typeof window === "undefined" && typeof module !== "undefined" && module.exports) {
    module.exports = {
      planAdoption: planAdoption,
      applyAdoption: applyAdoption,
      digestView: digestView,
      compressionToAdopt: compressionToAdopt,
    };
    return;
  }

  var STORAGE_KEY = "duiying_session_messages_v1";
  var SESSION_KEY = "duiying_dialog_session_v1";
  var CARRIED_KEY = "duiying_carried_digest_v1";
  var MODE_KEY = "duiying_chat_mode";

  var chatEl = document.getElementById("chat");
  var inputEl = document.getElementById("input");
  var sendBtn = document.getElementById("send-btn");
  var statusBar = document.getElementById("status-bar");
  var modeBtn = document.getElementById("mode-btn");
  var clearBtn = document.getElementById("clear-btn");
  var headerSub = document.getElementById("header-sub");

  var messages = loadMessages();
  var streaming = false;
  var chatMode = loadChatMode();
  var carriedDigest = loadCarriedDigest();
  var healthLine = "";

  function loadChatMode() {
    var saved = sessionStorage.getItem(MODE_KEY);
    return saved === "companion" ? "companion" : "dev";
  }

  function applyChatMode(mode) {
    chatMode = mode === "dev" ? "dev" : "companion";
    sessionStorage.setItem(MODE_KEY, chatMode);
    if (modeBtn) {
      modeBtn.textContent = chatMode === "dev" ? "开发" : "普通";
      modeBtn.classList.toggle("active", chatMode === "dev");
    }
    if (headerSub) {
      headerSub.textContent = chatMode === "dev"
        ? "开发轨会在接近上下文预算时压缩更早的对话"
        : "普通轨不压缩历史";
    }
  }

  function loadMessages() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Object.prototype.toString.call(parsed) === "[object Array]" ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveMessages() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-200)));
  }

  function newDialogSessionKey() {
    return "web-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function dialogSessionKey() {
    try {
      var cur = localStorage.getItem(SESSION_KEY) || "";
      if (cur) return cur;
      cur = newDialogSessionKey();
      localStorage.setItem(SESSION_KEY, cur);
      return cur;
    } catch (e) {
      return "";
    }
  }

  function rotateDialogSessionKey() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch (e) {}
    clearCarriedDigest();
    return dialogSessionKey();
  }

  function loadCarriedDigest() {
    try {
      var raw = localStorage.getItem(CARRIED_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved.digest !== "string" || !saved.digest) return null;
      if (saved.session !== (localStorage.getItem(SESSION_KEY) || "")) {
        localStorage.removeItem(CARRIED_KEY);
        return null;
      }
      return saved;
    } catch (e) {
      return null;
    }
  }

  function storeCarriedDigest(value) {
    try {
      if (value && value.digest) localStorage.setItem(CARRIED_KEY, JSON.stringify(value));
      else localStorage.removeItem(CARRIED_KEY);
      return true;
    } catch (e) {
      return false;
    }
  }

  function clearCarriedDigest() {
    carriedDigest = null;
    storeCarriedDigest(null);
  }

  function adoptDialogCompression(result, bubble) {
    var plan = planAdoption(messages, result);
    if (!plan || !result.digest) return false;
    var next = {
      session: localStorage.getItem(SESSION_KEY) || "",
      digest: result.digest,
      dropped: ((carriedDigest && carriedDigest.dropped) || 0) + plan.dropped,
      head_hosts: plan.headHosts.length,
      at: (result.archive && result.archive.at) || "",
    };
    if (!storeCarriedDigest(next)) return false;
    carriedDigest = next;
    applyAdoption(messages, plan);
    saveMessages();
    if (bubble) {
      bubble._compactionDropped = (bubble._compactionDropped || 0) + plan.dropped;
      showCompactionLine(bubble);
    }
    return true;
  }

  function showCompactionLine(bubble) {
    if (!bubble || !bubble._compactionDropped || !bubble.toolBody) return;
    var line = bubble.toolBody.querySelector(".compaction-line");
    if (!line) {
      line = document.createElement("div");
      line.className = "tool-line compaction-line";
      bubble.toolBody.appendChild(line);
    }
    line.textContent = "· 更早的 " + bubble._compactionDropped + " 条对话已压缩为摘要，原文已归档";
  }

  function appendDigestNotice() {
    var view = carriedDigest ? digestView(carriedDigest.digest) : null;
    if (!view) return;
    var details = document.createElement("details");
    details.className = "msg digest";
    var title = document.createElement("summary");
    title.textContent = "更早的 " + carriedDigest.dropped + " 条对话已压缩为摘要 · 点开查看";
    var body = document.createElement("div");
    body.className = "digest-body";
    body.textContent = view.body;
    details.appendChild(title);
    details.appendChild(body);
    chatEl.appendChild(details);
  }

  function fillToolBlock(block, body, tools, retrieval) {
    if (!block || !body) return;
    body.innerHTML = "";
    var lines = [];
    if (retrieval && retrieval.attempted) {
      lines.push(retrieval.injected ? "· 已检索记忆路标" : "· 检索无命中");
    }
    (tools || []).forEach(function (tool) {
      lines.push("· " + (tool.summary || tool.name || "工具"));
    });
    if (!lines.length) {
      block.hidden = true;
      return;
    }
    block.hidden = false;
    lines.forEach(function (text) {
      var div = document.createElement("div");
      div.className = "tool-line";
      div.textContent = text;
      body.appendChild(div);
    });
  }

  function setStatus(text, kind) {
    if (!statusBar) return;
    statusBar.textContent = text || "";
    statusBar.className = kind || "";
  }

  function render() {
    chatEl.innerHTML = "";
    if (messages.length === 0) {
      var empty = document.createElement("div");
      empty.className = "msg system";
      empty.textContent = "配置 API Key 后可以开始会话。检索默认关闭，在 config.yaml 里打开 memory.open_surface。";
      chatEl.appendChild(empty);
      return;
    }
    for (var i = 0; i < messages.length; i++) {
      if (carriedDigest && i === (carriedDigest.head_hosts || 0)) appendDigestNotice();
      appendBubble(messages[i].role, messages[i].content || "", false);
    }
  }

  function appendBubble(role, content) {
    var div = document.createElement("div");
    div.className = "msg " + role;
    var body = document.createElement("div");
    body.textContent = content || "";
    div.appendChild(body);
    if (role === "assistant") {
      var toolBlock = document.createElement("div");
      var toolBody = document.createElement("div");
      toolBlock.hidden = true;
      toolBlock.appendChild(toolBody);
      div.appendChild(toolBlock);
      div.toolBlock = toolBlock;
      div.toolBody = toolBody;
      div.answerBody = body;
    }
    chatEl.appendChild(div);
    chatEl.scrollTop = chatEl.scrollHeight;
    return div;
  }

  function chatPayload(strictGuard, sidecarRetry) {
    return {
      messages: messages
        .filter(function (m) { return m.role === "user" || m.role === "assistant"; })
        .map(function (m) { return { role: m.role, content: m.content || "" }; }),
      stream: true,
      strict_guard: !!strictGuard,
      sidecar_retry: !!sidecarRetry,
      mode: chatMode,
      session_key: dialogSessionKey(),
      carried_digest:
        chatMode === "dev" && carriedDigest ? carriedDigest.digest : "",
    };
  }

  function streamAssistantReply(bubble, strictGuard, sidecarRetry) {
    streaming = true;
    if (sendBtn) sendBtn.disabled = true;
    var payload = chatPayload(strictGuard, sidecarRetry);
    var fetchOpts = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    };
    var toolTraces = [];
    var retrievalMeta = {};
    var adoptedId = false;
    fetch("/api/chat", fetchOpts)
      .then(function (res) {
        if (!res.ok) {
          return res.text().then(function (t) { throw new Error(t || "HTTP " + res.status); });
        }
        if (!res.body || !res.body.getReader) throw new Error("浏览器不支持流式回复");
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var sseBuffer = "";
        var answerText = "";

        function handleMeta(json) {
          var next = compressionToAdopt(payload.mode, json.duiying_meta, adoptedId);
          if (next) {
            adoptedId = next.id;
            adoptDialogCompression(next.result, bubble);
          }
          if (json.duiying_meta.tools) toolTraces = json.duiying_meta.tools;
          if (json.duiying_meta.retrieval) retrievalMeta = json.duiying_meta.retrieval;
          fillToolBlock(bubble.toolBlock, bubble.toolBody, toolTraces, retrievalMeta);
          showCompactionLine(bubble);
        }

        function pump() {
          return reader.read().then(function (step) {
            if (step.done) return;
            sseBuffer += decoder.decode(step.value, { stream: true });
            var chunks = sseBuffer.split("\n\n");
            sseBuffer = chunks.pop() || "";
            chunks.forEach(function (block) {
              var line = block.trim();
              if (!line.startsWith("data:")) return;
              var data = line.slice(5).trim();
              if (data === "[DONE]") return;
              var json = JSON.parse(data);
              if (json.duiying_meta) {
                handleMeta(json);
                return;
              }
              if (json.error) throw new Error(json.error);
              var delta = ((json.choices || [])[0] || {}).delta || {};
              if (delta.content) {
                answerText += delta.content;
                bubble.answerBody.textContent = answerText;
              }
            });
            return pump();
          });
        }
        return pump();
      })
      .then(function () {
        messages.push({ role: "assistant", content: bubble.answerBody.textContent || "" });
        saveMessages();
        render();
      })
      .catch(function (err) {
        setStatus(err.message || String(err), "error");
      })
      .then(function () {
        streaming = false;
        if (sendBtn) sendBtn.disabled = false;
      });
  }

  function send() {
    if (streaming) return;
    var text = (inputEl.value || "").trim();
    if (!text) return;
    inputEl.value = "";
    messages.push({ role: "user", content: text });
    saveMessages();
    render();
    var bubble = appendBubble("assistant", "");
    streamAssistantReply(bubble, false, false);
  }

  if (sendBtn) sendBtn.addEventListener("click", send);
  if (inputEl) {
    inputEl.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        send();
      }
    });
  }
  if (modeBtn) {
    modeBtn.addEventListener("click", function () {
      applyChatMode(chatMode === "dev" ? "companion" : "dev");
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener("click", function () {
      messages = [];
      saveMessages();
      rotateDialogSessionKey();
      render();
      setStatus(healthLine);
    });
  }
  applyChatMode(chatMode);
  render();
  fetch("/api/health")
    .then(function (res) { return res.json(); })
    .then(function (data) {
      var bits = [];
      bits.push(data.api_configured ? "API 已配置" : "未配置 API Key");
      if (data.context_compress) bits.push("提醒线 " + data.context_compress.nudge_threshold);
      if (data.open_surface) bits.push(data.open_surface.enabled ? "检索已开" : "检索关闭");
      healthLine = bits.join(" · ");
      setStatus(healthLine);
    })
    .catch(function () { setStatus("会话服务未响应", "error"); });
})();

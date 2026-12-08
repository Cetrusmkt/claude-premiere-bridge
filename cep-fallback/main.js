// Lado JS (CEP, invisível) do fallback ExtendScript.
// Conecta no hub local (mesma porta do painel UXP) com role "cep" e repassa cada chamada para
// host/index.jsx via evalScript. Não usa Node nem bibliotecas externas.
(function () {
  var PORT = 47653;
  var URL = "ws://127.0.0.1:" + PORT;
  var ws = null;
  var busy = Promise.resolve();

  function evalScript(code) {
    return new Promise(function (resolve) {
      window.__adobe_cep__.evalScript(code, function (res) {
        resolve(res);
      });
    });
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function handle(msg) {
    var code = "cb_dispatch(" + JSON.stringify(msg.cmd) + "," + JSON.stringify(JSON.stringify(msg.args || {})) + ")";
    return evalScript(code).then(function (raw) {
      var out;
      try {
        out = JSON.parse(raw);
      } catch (e) {
        out = { ok: false, error: "resposta inválida do ExtendScript: " + String(raw).slice(0, 300) };
      }
      if (out.ok) send({ type: "result", id: msg.id, ok: true, result: out.result });
      else send({ type: "result", id: msg.id, ok: false, error: out.error || "erro no ExtendScript" });
    });
  }

  function connect() {
    try {
      ws = new WebSocket(URL);
    } catch (e) {
      setTimeout(connect, 3000);
      return;
    }
    ws.onopen = function () {
      evalScript("cb_dispatch('version','{}')").then(function (v) {
        var info = {};
        try { info = JSON.parse(v).result || {}; } catch (e) {}
        send({ type: "hello", role: "cep", plugin: "com.sanar.claudebridge.es", pluginVersion: "0.1.0", hostVersion: info.version, extendscript: true });
      });
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type !== "call") return;
      busy = busy.then(function () { return handle(msg); }).catch(function () {});
    };
    ws.onclose = function () {
      ws = null;
      setTimeout(connect, 3000);
    };
    ws.onerror = function () {};
  }

  connect();
})();

const $ = (id) => document.getElementById(id);
let busy = false;

function addBubble(kind, text) {
  const el = document.createElement("div");
  el.className = `bubble ${kind}`;
  el.textContent = text;
  $("chat").appendChild(el);
  $("chat").scrollTop = $("chat").scrollHeight;
  return el;
}

function log(line) {
  const pre = $("log");
  pre.textContent += line + "\n";
  const lines = pre.textContent.split("\n");
  if (lines.length > 400) pre.textContent = lines.slice(-400).join("\n");
  pre.scrollTop = pre.scrollHeight;
}

async function refreshStatus() {
  const s = await window.api.authStatus();
  $("status").textContent = s.signedIn
    ? `signed in${s.email ? " as " + s.email : ""}`
    : "not signed in";
  $("signin").hidden = s.signedIn;
  $("signout").hidden = !s.signedIn;
  if (s.signedIn && s.expiresInSec != null) $("status").textContent += ` · token ${s.expiresInSec}s`;
}

$("signin").onclick = async () => {
  $("signin").disabled = true;
  try {
    await window.api.signIn();
  } catch (e) {
    log("sign-in error: " + e.message);
  } finally {
    $("signin").disabled = false;
    refreshStatus();
  }
};

$("savesecret").onclick = async () => {
  const v = $("secret").value;
  await window.api.setSecret(v);
  log(v ? "client secret override saved" : "client secret override cleared");
  $("secret").value = "";
};

$("signout").onclick = async () => {
  await window.api.signOut();
  refreshStatus();
};

$("send").onclick = async () => {
  if (busy) return;
  const prompt = $("prompt").value.trim();
  if (!prompt) return;
  busy = true;
  $("send").disabled = true;
  $("prompt").value = "";
  addBubble("user", prompt);
  const answer = addBubble("assistant", "");
  try {
    await window.api.send(prompt);
  } finally {
    busy = false;
    $("send").disabled = false;
    if (!answer.textContent) answer.textContent = "(no answer)";
  }
};

window.api.onText((t) => {
  const last = $("chat").lastElementChild;
  if (last && last.classList.contains("assistant")) {
    last.textContent += (last.textContent ? "\n\n" : "") + t;
    $("chat").scrollTop = $("chat").scrollHeight;
  }
});

window.api.onTool((ev) => log(`tool: ${ev.name} ${ev.status} ${typeof ev.detail === "string" ? ev.detail.slice(0, 120) : JSON.stringify(ev.detail).slice(0, 120)}`));
window.api.onConversation((c) => ($("conv").textContent = c));
window.api.onError((m) => {
  log("error: " + m);
  addBubble("error", m);
});
window.api.onLog((m) => log(m.replace(/^\[[^\]]+\]\s*/, "")));

$("prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    $("send").click();
  }
});

refreshStatus();

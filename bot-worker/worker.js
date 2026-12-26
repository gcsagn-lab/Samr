// Ghost AI Telegram Bot — Cloudflare Worker (webhook)
// لا توكن ولا أسرار داخل الكود: BOT_TOKEN وADMIN_ID وWEBHOOK_SECRET وGEMINI_API_KEY من secrets فقط.

export const PLANS = {
  10: { days: 1, msgs: 500 },
  25: { days: 7, msgs: 2500 },
  50: { days: 30, msgs: 10000 },
};
export const FREE_DAILY = 20;
const MAX_FILE_BYTES = 2_000_000;
const MAX_TEXT_CHARS = 60_000;
const DEFAULT_GHOST_CHAT_URL = "https://ghost-server.gcsagn.workers.dev/chat";
const GEMINI_TEXT_MODEL = "gemini-3.5-flash-lite";
const GEMINI_IMAGE_MODEL = "gemini-3.1-flash-lite-image";
const DEFAULT_OLLAMA_URL = "https://11434-agrjxlv5ohcglbcjet5g4ljh64.instabox.tech";
const SYSTEM =
  "أنت جوست، ذكاء اصطناعي صنّعك صالح عباس. تساعد الناس بالبرمجة بالعربي وبالعراقي، " +
  "تشرح الكود خطوة بخطوة وبأمثلة قصيرة. إذا سُئلت من أنت قل: أنا جوست، ذكاء اصطناعي صنّعني صالح عباس.";

const nowSec = () => Math.floor(Date.now() / 1000);
const todayUTC = () => new Date().toISOString().slice(0, 10);
const adminId = (env) => Number(env.ADMIN_ID || 0);
const isAdmin = (env, uid) => adminId(env) !== 0 && Number(uid) === adminId(env);

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function makeCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `GHOST-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

function kv(env) {
  if (!env.GHOST_BOT_KV) throw new Error("GHOST_BOT_KV binding is missing");
  return env.GHOST_BOT_KV;
}

async function getJSON(env, key, fallback) {
  const raw = await kv(env).get(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
const putJSON = (env, key, value, opts) => kv(env).put(key, JSON.stringify(value), opts);

async function getUser(env, uid) {
  return getJSON(env, `user:${uid}`, { until: 0, msgsLeft: 0, freeDay: "", freeUsed: 0, history: [] });
}
const saveUser = (env, uid, user) => putJSON(env, `user:${uid}`, user);

async function canChat(env, uid) {
  if (isAdmin(env, uid)) return { ok: true, user: await getUser(env, uid) };
  const user = await getUser(env, uid);
  if (user.freeDay !== todayUTC()) { user.freeDay = todayUTC(); user.freeUsed = 0; await saveUser(env, uid, user); }
  const subscribed = user.until > nowSec() && user.msgsLeft > 0;
  return { ok: subscribed || user.freeUsed < FREE_DAILY, user, subscribed };
}

async function spend(env, uid, user, subscribed) {
  if (isAdmin(env, uid)) return;
  if (subscribed) user.msgsLeft = Math.max(0, user.msgsLeft - 1);
  else user.freeUsed += 1;
  await saveUser(env, uid, user);
}

async function tg(env, method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(`Telegram ${method} failed: ${res.status} ${data.description || ""}`);
  return data.result;
}

function splitText(text, limit = 4000) {
  const chunks = [];
  let rest = String(text || "");
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : ["…"];
}

async function send(env, chatId, text, extra = {}) {
  const chunks = splitText(text);
  let last;
  for (let i = 0; i < chunks.length; i++) {
    last = await tg(env, "sendMessage", {
      chat_id: chatId,
      text: chunks[i],
      ...(i === chunks.length - 1 ? extra : {}),
    });
  }
  return last;
}

const typing = (env, chatId) => tg(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

async function ghostChat(env, messages) {
  const url = env.GHOST_CHAT_URL || DEFAULT_GHOST_CHAT_URL;
  const init = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "kilo-auto/free", messages }),
  };
  const res = env.GHOST_SERVER ? await env.GHOST_SERVER.fetch(url, init) : await fetch(url, init);
  if (!res.ok) throw new Error(`Ghost server ${res.status}`);
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("Ghost server returned no content");
  return content;
}

const hasGemini = (env) => Boolean(env.GEMINI_API_KEY);

async function geminiGenerate(env, model, body) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}`);
  return res.json();
}

function geminiParts(data) {
  return data?.candidates?.[0]?.content?.parts || [];
}

async function geminiChat(env, messages) {
  const system = messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
  const contents = messages.filter((m) => m.role !== "system").map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }],
  }));
  const data = await geminiGenerate(env, GEMINI_TEXT_MODEL, {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents,
  });
  const text = geminiParts(data).map((p) => p.text || "").join("").trim();
  if (!text) throw new Error("Gemini returned no text");
  return text;
}

async function smartChat(env, messages) {
  if (hasGemini(env)) {
    try { return await geminiChat(env, messages); } catch (e) { console.error("gemini chat error", e?.message || e); }
  }
  return ghostChat(env, messages);
}

async function geminiImage(env, prompt) {
  const data = await geminiGenerate(env, GEMINI_IMAGE_MODEL, {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
  });
  for (const part of geminiParts(data)) {
    const inline = part.inlineData || part.inline_data;
    if (inline?.data) return { base64: inline.data, mime: inline.mimeType || inline.mime_type || "image/png" };
  }
  throw new Error("Gemini returned no image");
}

function bufferFromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sendPhoto(env, chatId, bytes, mime, caption = "") {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption);
  form.append("photo", new Blob([bytes], { type: mime }), "ghost-image.png");
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(`Telegram sendPhoto failed: ${res.status}`);
  return data.result;
}

async function handleImageGen(env, msg, prompt) {
  const chatId = msg.chat.id;
  const uid = msg.from.id;
  if (!prompt) return send(env, chatId, "اكتب وصف الصورة هيج: /image شبح أسود فوق بغداد بليل");
  if (!hasGemini(env)) return send(env, chatId, "توليد الصور بـGemini غير مفعّل بعد 👻 يحتاج مفتاح Gemini ينضاف للبوت أولاً.");
  const gate = await canChat(env, uid);
  if (!gate.ok) return send(env, chatId, "خلصت رسائلك المجانية اليوم. اشترك من /buy أو فعّل كود بـ /code");
  await tg(env, "sendChatAction", { chat_id: chatId, action: "upload_photo" }).catch(() => {});
  await spend(env, uid, gate.user, gate.subscribed);
  try {
    const image = await geminiImage(env, prompt);
    return await sendPhoto(env, chatId, bufferFromBase64(image.base64), image.mime, "صورة جوست 👻");
  } catch (e) {
    console.error("gemini image error", e?.message || e);
    try {
      const flux = await fetch("https://image.pollinations.ai/prompt/" + encodeURIComponent(prompt) + "?model=flux&width=1024&height=1024&nologo=true");
      if (!flux.ok) throw new Error("FLUX " + flux.status);
      return await sendPhoto(env, chatId, new Uint8Array(await flux.arrayBuffer()), flux.headers.get("content-type") || "image/jpeg", "صورة جوست 👻");
    } catch (e2) {
      console.error("flux image error", e2?.message || e2);
      return send(env, chatId, "ما كدرت أولّد الصورة هسه، حاول بعد شوية أو غيّر الوصف.");
    }
  }
}

async function mistralChat(env, messages, model = "mistral:7b") {
  if (model === "mistral:7b" && env.AI) {
    try {
      const out = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", {
        messages: [{ role: "system", content: SYSTEM }, ...messages],
        max_tokens: 1024,
      });
      const content = out?.response || out?.result?.response;
      if (content) return content;
    } catch (e) { console.error("cloudflare mistral error", e?.message || e); }
  }
  const base = (env.OLLAMA_URL || DEFAULT_OLLAMA_URL).replace(/\/$/, "");
  const res = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, stream: false }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}`);
  const data = await res.json();
  const content = data?.message?.content;
  if (!content) throw new Error("Ollama returned no content");
  return content;
}

async function ghostReply(env, uid, user, text) {
  if (/^(من انت|منو انت|انت منو|who are you)[؟?\s]*$/i.test(text.trim())) {
    return "أنا جوست، ذكاء اصطناعي صنّعني صالح عباس 👻 أساعدك بالبرمجة بالعربي وبالعراقي خطوة بخطوة.";
  }
  const history = Array.isArray(user.history) ? user.history.slice(-6) : [];
  const useMistral = user.model === "mistral" && (isAdmin(env, uid) || ((user.until || 0) > nowSec() && (user.msgsLeft || 0) > 0));
  const reply = useMistral
    ? await mistralChat(env, [...history, { role: "user", content: text }], isAdmin(env, uid) ? "ghost-mistral" : "mistral:7b")
    : await smartChat(env, [
        { role: "system", content: SYSTEM },
        ...history,
        { role: "user", content: text },
      ]);
  user.history = [...history, { role: "user", content: text.slice(0, 2000) }, { role: "assistant", content: reply.slice(0, 2000) }].slice(-6);
  await saveUser(env, uid, user);
  return reply;
}

async function createCodes(env, stars, count) {
  if (!PLANS[stars]) throw new Error("bad plan");
  const codes = [];
  for (let i = 0; i < count; i++) {
    const code = makeCode();
    const hash = await sha256Hex(code);
    await putJSON(env, `code:${hash}`, { stars, usedBy: 0, createdAt: nowSec() });
    codes.push(code);
  }
  return codes;
}

async function redeem(env, uid, rawCode) {
  const code = String(rawCode || "").trim().toUpperCase();
  const hash = await sha256Hex(code);
  const rec = await getJSON(env, `code:${hash}`, null);
  if (!rec) return "الكود مو صحيح.";
  if (rec.usedBy) return "هذا الكود مستعمل قبل.";
  const plan = PLANS[rec.stars];
  if (!plan) return "الكود مو صحيح.";
  // علّم الكود مستعملاً قبل الإضافة حتى نقلّل إعادة الاستعمال. KV اتساقه نهائي،
  // فطلبان متزامنان تماماً قد يمرّان نظرياً؛ الحل الأقوى لاحقاً Durable Object أو D1 بمعاملة.
  await putJSON(env, `code:${hash}`, { ...rec, usedBy: uid, usedAt: nowSec() });
  const user = await getUser(env, uid);
  user.until = Math.max(user.until || 0, nowSec()) + plan.days * 86400;
  user.msgsLeft = (user.msgsLeft || 0) + plan.msgs;
  await saveUser(env, uid, user);
  return `تم التفعيل ✅ خطتك ${rec.stars} نجمة: ${plan.days} يوم و${plan.msgs} رسالة.`;
}

function plansKeyboard() {
  return {
    inline_keyboard: Object.entries(PLANS).map(([stars, p]) => [
      { text: `⭐ ${stars} نجمة — ${p.days} يوم / ${p.msgs} رسالة`, callback_data: `buy:${stars}` },
    ]),
  };
}

async function downloadTelegramFile(env, fileId) {
  const info = await tg(env, "getFile", { file_id: fileId });
  const res = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.file_path}`);
  if (!res.ok) throw new Error(`Telegram file download ${res.status}`);
  return { bytes: await res.arrayBuffer(), filePath: info.file_path || "" };
}

function base64FromBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function mimeFromPath(path, fallback = "image/jpeg") {
  const ext = String(path).split(".").pop().toLowerCase();
  return { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" }[ext] || fallback;
}

async function ghostVision(env, buffer, filePath, caption) {
  const mime = mimeFromPath(filePath);
  const ask = caption || "اشرح شنو بالصورة وساعدني بيها، وإذا بيها كود أو خطأ برمجي اشرحه وصلحه.";
  if (hasGemini(env)) {
    try {
      const data = await geminiGenerate(env, GEMINI_TEXT_MODEL, {
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [
          { text: ask },
          { inlineData: { mimeType: mime, data: base64FromBuffer(buffer) } },
        ] }],
      });
      const text = geminiParts(data).map((p) => p.text || "").join("").trim();
      if (text) return text;
      throw new Error("Gemini returned no text");
    } catch (e) { console.error("gemini vision error", e?.message || e); }
  }
  return ghostChat(env, [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: [
        { type: "text", text: ask },
        { type: "image_url", image_url: { url: `data:${mime};base64,${base64FromBuffer(buffer)}` } },
      ],
    },
  ]);
}

async function sendDocument(env, chatId, filename, bytes, caption = "") {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption);
  form.append("document", new Blob([bytes]), filename);
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(`Telegram sendDocument failed: ${res.status}`);
  return data.result;
}

const ENHANCE_WORDS = ["جودة", "حسّن", "حسن", "وضوح", "enhance", "hd"];

async function handleMedia(env, msg) {
  const chatId = msg.chat.id;
  const uid = msg.from.id;
  const caption = (msg.caption || "").trim();
  const gate = await canChat(env, uid);
  if (!gate.ok) return send(env, chatId, "خلصت رسائلك المجانية اليوم. اشترك من /buy أو فعّل كود بـ /code");
  await typing(env, chatId);

  if (msg.photo?.length) {
    if (ENHANCE_WORDS.some((w) => caption.toLowerCase().includes(w))) {
      // بصدق: Worker ما بيه Pillow، وتحسين الصورة الحقيقي غير متاح بهاي النسخة.
      return send(env, chatId, "تحسين جودة الصورة غير متاح بنسخة Cloudflare هاي 👻 أرسل الصورة بدون كلمة «جودة» وأشرحها لك أو أصلح الكود اللي بيها.");
    }
    await spend(env, uid, gate.user, gate.subscribed);
    const { bytes, filePath } = await downloadTelegramFile(env, msg.photo[msg.photo.length - 1].file_id);
    try {
      return await send(env, chatId, await ghostVision(env, bytes, filePath, caption));
    } catch {
      return send(env, chatId, "ما كدرت أقرأ الصورة هسه، حاول بعد شوية.");
    }
  }

  const doc = msg.document;
  if (!doc) return;
  const name = doc.file_name || "file.txt";
  if ((doc.file_size || 0) > MAX_FILE_BYTES) return send(env, chatId, "الملف كبير، الحد 2 ميجا.");
  await spend(env, uid, gate.user, gate.subscribed);
  const { bytes, filePath } = await downloadTelegramFile(env, doc.file_id);
  if (bytes.byteLength > MAX_FILE_BYTES) return send(env, chatId, "الملف كبير، الحد 2 ميجا.");
  if ((doc.mime_type || "").startsWith("image/")) {
    try {
      return await send(env, chatId, await ghostVision(env, bytes, filePath, caption));
    } catch {
      return send(env, chatId, "ما كدرت أقرأ الصورة هسه، حاول بعد شوية.");
    }
  }
  let textIn;
  try {
    textIn = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return send(env, chatId, "هذا الملف مو نصي، ما أكدر أعدّل عليه. أرسل ملف كود أو نص.");
  }
  const ask = caption || "راجع هذا الملف، صلّح أخطاءه وحسّنه، وارجع بالنسخة المعدّلة كاملة فقط بدون شرح.";
  let reply;
  try {
    reply = await smartChat(env, [
      { role: "system", content: SYSTEM },
      { role: "user", content: `${ask}\n\nاسم الملف: ${name}\n\`\`\`\n${textIn.slice(0, MAX_TEXT_CHARS)}\n\`\`\`` },
    ]);
  } catch {
    return send(env, chatId, "السيرفر مشغول هسه، حاول بعد شوية.");
  }
  if (reply.includes("```")) {
    let edited = reply.split("```")[1] || "";
    if (edited.includes("\n")) edited = edited.slice(edited.indexOf("\n") + 1);
    return sendDocument(env, chatId, name, new TextEncoder().encode(edited.trim()), "الملف المعدّل 👻");
  }
  return send(env, chatId, reply);
}

async function handleMessage(env, msg) {
  const chatId = msg.chat.id;
  const uid = msg.from.id;

  if (msg.successful_payment) return handlePayment(env, msg);
  if (msg.photo || msg.document) return handleMedia(env, msg);

  const text = (msg.text || "").trim();
  if (!text) return;
  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.split("@")[0].toLowerCase();

  if (cmd === "/start" || cmd === "/help") {
    return send(env, chatId,
      "هلا بيك 👻 أني جوست، ذكاء اصطناعي صنّعني صالح عباس. أساعدك بالبرمجة خطوة بخطوة.\n" +
      `عندك ${FREE_DAILY} رسالة مجانية كل يوم. للاشتراك: /buy\n` +
      "عندك كود؟ أرسله هيج: /code GHOST-XXXX-XXXX-XXXX\n" +
      "تكدر ترسل صورة أشرحها، أو ملف كود أعدّله وأرجّعه لك.\n" +
      "ولتوليد صورة: /image وصف الصورة، أو اكتب: ارسم وصف الصورة.\n" +
      "ولاختيار النموذج: /model");
  }
  if (cmd === "/model") {
    const user = await getUser(env, uid);
    const current = user.model === "mistral" ? "Ghost Mistral" : "جوست الأساسي";
    return send(env, chatId, `النموذج الحالي: ${current}\nاختار النموذج:`, {
      reply_markup: { inline_keyboard: [
        [{ text: "👻 جوست الأساسي", callback_data: "model:ghost" }],
        [{ text: "🧠 Ghost Mistral", callback_data: "model:mistral" }],
      ] },
    });
  }
  if (cmd === "/image") {
    return handleImageGen(env, msg, text.slice(rawCmd.length).trim());
  }
  if (cmd === "/buy" || cmd === "/plans") {
    return send(env, chatId, "اختار خطتك وادفع بنجوم تيليجرام، وبعد الدفع يوصلك كود التفعيل:", { reply_markup: plansKeyboard() });
  }
  if (cmd === "/code") {
    return send(env, chatId, args[0] ? await redeem(env, uid, args[0]) : "أرسل الكود هيج: /code GHOST-XXXX-XXXX-XXXX");
  }
  if (cmd === "/status") {
    if (isAdmin(env, uid)) return send(env, chatId, "أنت الأدمن 👑 استعمالك بلا حد.");
    const user = await getUser(env, uid);
    if (user.freeDay !== todayUTC()) { user.freeDay = todayUTC(); user.freeUsed = 0; await saveUser(env, uid, user); }
    if (user.until > nowSec()) {
      const until = new Date(user.until * 1000).toISOString().replace("T", " ").slice(0, 16);
      return send(env, chatId, `اشتراكك شغال لحد ${until} UTC وباقيلك ${user.msgsLeft} رسالة.`);
    }
    return send(env, chatId, `ما عندك اشتراك شغال. باقيلك اليوم ${Math.max(0, FREE_DAILY - user.freeUsed)} رسالة مجانية. للاشتراك: /buy`);
  }
  if (cmd === "/gencode") {
    if (!isAdmin(env, uid)) return send(env, chatId, "هذا الأمر للأدمن بس.");
    const stars = Number(args[0]);
    const count = args[1] === undefined ? 1 : Number(args[1]);
    if (!PLANS[stars] || !Number.isInteger(count) || count < 1 || count > 100) {
      return send(env, chatId, "الاستعمال: /gencode 10 5  (السعر بالنجوم ثم العدد)");
    }
    const codes = await createCodes(env, stars, count);
    return send(env, chatId, `أكواد ${stars} نجمة:\n${codes.join("\n")}`);
  }
  if (cmd === "/stats") {
    if (!isAdmin(env, uid)) return send(env, chatId, "هذا الأمر للأدمن بس.");
    const users = await kv(env).list({ prefix: "user:", limit: 1000 });
    const codes = await kv(env).list({ prefix: "code:", limit: 1000 });
    return send(env, chatId, `المستخدمون المسجلون: ${users.keys.length}\nالأكواد المصدرة: ${codes.keys.length}`);
  }
  if (cmd === "/clear") {
    const user = await getUser(env, uid);
    user.history = [];
    await saveUser(env, uid, user);
    return send(env, chatId, "مسحت سياق المحادثة 👻 ابدي من جديد.");
  }
  if (text.startsWith("/")) return send(env, chatId, "الأوامر: /start /buy /code /status /image /model /clear");
  const draw = text.match(/^ارسم(?:لي)?\s+(.+)$/s);
  if (draw) return handleImageGen(env, msg, draw[1].trim());

  const gate = await canChat(env, uid);
  if (!gate.ok) return send(env, chatId, "خلصت رسائلك المجانية اليوم. اشترك من /buy أو فعّل كود بـ /code");
  await typing(env, chatId);
  await spend(env, uid, gate.user, gate.subscribed);
  try {
    return await send(env, chatId, await ghostReply(env, uid, gate.user, text));
  } catch {
    return send(env, chatId, "السيرفر مشغول هسه، حاول بعد شوية.");
  }
}

async function handleCallback(env, cb) {
  const uid = cb.from.id;
  const chatId = cb.message?.chat?.id;
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});
  const data = cb.data || "";
  if (!chatId) return;
  if (data.startsWith("model:")) {
    const choice = data.split(":")[1];
    const user = await getUser(env, uid);
    if (choice === "mistral" && !isAdmin(env, uid) && !((user.until || 0) > nowSec() && (user.msgsLeft || 0) > 0)) {
      return send(env, chatId, "نموذج Ghost Mistral للمشتركين بس. اشترك من /buy أو فعّل كود بـ /code");
    }
    user.model = choice === "mistral" ? "mistral" : "ghost";
    user.history = [];
    await saveUser(env, uid, user);
    return send(env, chatId, user.model === "mistral" ? "تم ✅ صار النموذج Ghost Mistral." : "تم ✅ رجع النموذج لجوست الأساسي.");
  }
  if (!data.startsWith("buy:")) return;
  const stars = Number(data.split(":")[1]);
  const plan = PLANS[stars];
  if (!plan) return;
  await tg(env, "sendInvoice", {
    chat_id: chatId,
    title: `اشتراك جوست ${stars} نجمة`,
    description: `${plan.days} يوم و${plan.msgs} رسالة ويا جوست للبرمجة`,
    payload: `ghost:${stars}:${uid}`,
    currency: "XTR",
    prices: [{ label: `${stars} نجمة`, amount: stars }],
  });
}

async function handlePreCheckout(env, query) {
  const parts = String(query.invoice_payload || "").split(":");
  const stars = Number(parts[1]);
  const ok = parts[0] === "ghost" && Boolean(PLANS[stars]) &&
    query.currency === "XTR" && query.total_amount === stars;
  await tg(env, "answerPreCheckoutQuery", {
    pre_checkout_query_id: query.id,
    ok,
    ...(ok ? {} : { error_message: "هاي الخطة غير صالحة، ارجع اختار من /buy" }),
  });
}

async function handlePayment(env, msg) {
  const chatId = msg.chat.id;
  const payment = msg.successful_payment;
  const chargeId = payment.telegram_payment_charge_id || "";
  // منع تكرار نفس الدفعة إذا أعاد تيليجرام إرسال الـupdate.
  if (chargeId) {
    const seen = await kv(env).get(`payment:${chargeId}`);
    if (seen) return;
    await kv(env).put(`payment:${chargeId}`, "1", { expirationTtl: 60 * 60 * 24 * 365 });
  }
  const stars = Number(String(payment.invoice_payload || "").split(":")[1]);
  if (!PLANS[stars] || payment.currency !== "XTR" || payment.total_amount !== stars) {
    return send(env, chatId, "وصل الدفع بس الخطة ما انعرفت، راسل الأدمن.");
  }
  const [code] = await createCodes(env, stars, 1);
  return send(env, chatId, `شكراً لاشتراكك ⭐ كودك:\n${code}\nفعّله بـ: /code ${code}`);
}

export async function handleUpdate(env, update) {
  // تجاهل update مكرر وصل مرتين من تيليجرام.
  if (update.update_id !== undefined) {
    const key = `update:${update.update_id}`;
    if (await kv(env).get(key)) return;
    await kv(env).put(key, "1", { expirationTtl: 60 * 60 * 24 });
  }
  if (update.pre_checkout_query) return handlePreCheckout(env, update.pre_checkout_query);
  if (update.callback_query) return handleCallback(env, update.callback_query);
  if (update.message) return handleMessage(env, update.message);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return Response.json({ ok: true, service: "ghost-telegram-bot" });
    }
    if (request.method === "GET" && url.pathname === "/setup") {
      if (!env.BOT_TOKEN) return Response.json({ ok: false, error: "BOT_TOKEN missing" }, { status: 500 });
      const me = await tg(env, "getMe", {});
      const hook = await tg(env, "setWebhook", {
        url: url.origin + "/webhook",
        allowed_updates: ["message", "callback_query", "pre_checkout_query"],
        drop_pending_updates: false,
      });
      const cmds = await tg(env, "setMyCommands", {
        commands: [
          { command: "start", description: "بدء" },
          { command: "buy", description: "اشتراك بالنجوم" },
          { command: "code", description: "تفعيل كود" },
          { command: "status", description: "حالة اشتراكي" },
          { command: "image", description: "توليد صورة" },
          { command: "model", description: "اختيار النموذج" },
          { command: "clear", description: "مسح المحادثة" },
        ],
      });
      return Response.json({ ok: Boolean(me?.username && hook && cmds), bot: me?.username || null, webhook: Boolean(hook), commands: Boolean(cmds) });
    }
    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }
    if (env.WEBHOOK_SECRET) {
      const given = request.headers.get("x-telegram-bot-api-secret-token") || "";
      if (given !== env.WEBHOOK_SECRET) return new Response("Forbidden", { status: 403 });
    }
    if (!env.BOT_TOKEN || !env.ADMIN_ID || !env.GHOST_BOT_KV) {
      return new Response("Bot is not configured", { status: 500 });
    }
    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad JSON", { status: 400 });
    }
    ctx.waitUntil(handleUpdate(env, update).catch((err) => console.error("update error", err?.message || err)));
    return Response.json({ ok: true });
  },
};

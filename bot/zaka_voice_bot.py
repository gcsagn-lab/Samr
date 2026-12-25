#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Zaka Voice Bot v2 — بوت تليجرام لتحويل النص إلى صوت مع قائمة خيارات داخلية
محرك الصوت: Fish Audio TTS

التشغيل:
    pip install requests
    python zaka_voice_bot.py
"""

import html
import io
import json
import os
import re
import time

import requests

# ===================== الإعدادات =====================
BOT_TOKEN = os.environ.get("BOT_TOKEN", "PUT_YOUR_BOT_TOKEN_HERE")  # من @BotFather

FISH_API_URL = "https://api.fish.audio/v1/tts"
FISH_API_KEY = "sk-fish-sZdzszb0g07CiffrshcMFDFwWQjDxleaUj-KuT3B2qc"
FISH_MODEL = "s3-pro-free"
DEFAULT_VOICE_ID = "6843639bb79c4b0ba2c15307280465ca"

MAX_CHARS_PER_REQUEST = 480     # أقصى عدد أحرف للطلب الواحد
MAX_TEXT_PER_MESSAGE = 6000     # أقصى طول نص للرسالة الواحدة
PREVIEW_TEXT = "أهلاً بك في بوت زاكا للصوت، هذي معاينة بصوتك الحالي وسرعتك الحالية."

TG_API = "https://api.telegram.org/bot" + BOT_TOKEN
SETTINGS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "voice_bot_settings.json")

SPEEDS = [0.7, 0.8, 1.0, 1.2, 1.5, 1.8, 2.0]

# ===================== إعدادات المستخدمين =====================
def load_settings():
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_settings(data):
    try:
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
    except Exception:
        pass


SETTINGS = load_settings()


def get_user(uid):
    u = SETTINGS.setdefault(
        str(uid),
        {"voice_id": DEFAULT_VOICE_ID, "speed": 1.0, "format": "voice", "auto": True, "count": 0},
    )
    u.setdefault("voice_id", DEFAULT_VOICE_ID)
    u.setdefault("speed", 1.0)
    u.setdefault("format", "voice")
    u.setdefault("auto", True)
    u.setdefault("count", 0)
    u.setdefault("voices", [DEFAULT_VOICE_ID])
    if DEFAULT_VOICE_ID not in u["voices"]:
        u["voices"].insert(0, DEFAULT_VOICE_ID)
    return u


def esc(s):
    return html.escape(str(s), quote=False)


# ===================== Telegram API =====================
def tg(method, **kwargs):
    try:
        r = requests.post(f"{TG_API}/{method}", timeout=(10, 120), **kwargs)
        return r.json()
    except Exception:
        return {"ok": False}


def send_text(chat_id, text, reply_to=None, keyboard=None):
    payload = {"chat_id": chat_id, "text": text, "parse_mode": "HTML"}
    if reply_to:
        payload["reply_to_message_id"] = reply_to
    if keyboard is not None:
        payload["reply_markup"] = json.dumps({"inline_keyboard": keyboard})
    return tg("sendMessage", data=payload)


def edit_text(chat_id, message_id, text, keyboard=None):
    payload = {"chat_id": chat_id, "message_id": message_id, "text": text, "parse_mode": "HTML"}
    if keyboard is not None:
        payload["reply_markup"] = json.dumps({"inline_keyboard": keyboard})
    return tg("editMessageText", data=payload)


def answer_cb(cb_id, text=None):
    data = {"callback_query_id": cb_id}
    if text:
        data["text"] = text
    tg("answerCallbackQuery", data=data)


def send_voice(chat_id, mp3_bytes, reply_to=None, caption=None):
    files = {"voice": ("voice.mp3", mp3_bytes, "audio/mpeg")}
    data = {"chat_id": chat_id}
    if reply_to:
        data["reply_to_message_id"] = reply_to
    if caption:
        data["caption"] = caption
    return tg("sendVoice", data=data, files=files)


def send_audio_file(chat_id, mp3_bytes, reply_to=None, title="Zaka Voice"):
    files = {"audio": ("voice.mp3", mp3_bytes, "audio/mpeg")}
    data = {"chat_id": chat_id, "title": title, "performer": "Zaka"}
    if reply_to:
        data["reply_to_message_id"] = reply_to
    return tg("sendAudio", data=data, files=files)


def send_action(chat_id, action="record_voice"):
    tg("sendChatAction", data={"chat_id": chat_id, "action": action})


# ===================== Fish Audio TTS =====================
def fish_tts(text, voice_id, speed=1.0):
    """يرجع بايتات MP3 أو None عند الفشل."""
    headers = {
        "Authorization": "Bearer " + FISH_API_KEY,
        "Content-Type": "application/json",
        "model": FISH_MODEL,
        "Accept": "*/*",
    }
    body = {
        "text": text,
        "reference_id": voice_id,
        "format": "mp3",
    }
    if speed and abs(speed - 1.0) > 0.01:
        body["prosody"] = {"speed": float(speed)}

    for attempt in range(2):
        try:
            r = requests.post(FISH_API_URL, headers=headers, json=body, timeout=(15, 120))
            if r.status_code == 200 and len(r.content) > 500:
                return r.content
            time.sleep(1.5)
        except Exception:
            time.sleep(1.5)
    return None


# ===================== تقسيم النص =====================
def split_text(text, limit=MAX_CHARS_PER_REQUEST):
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) <= limit:
        return [text] if text else []

    parts = []
    chunks = re.split(r"(?<=[.!?؟؛\n])\s+", text)
    buf = ""
    for ch in chunks:
        if not ch:
            continue
        if len(ch) > limit:
            if buf:
                parts.append(buf.strip())
                buf = ""
            words = ch.split(" ")
            cur = ""
            for w in words:
                if len(cur) + len(w) + 1 > limit:
                    parts.append(cur.strip())
                    cur = w
                else:
                    cur = (cur + " " + w).strip()
            if cur:
                buf = cur
        elif len(buf) + len(ch) + 1 > limit:
            parts.append(buf.strip())
            buf = ch
        else:
            buf = (buf + " " + ch).strip()
    if buf:
        parts.append(buf.strip())
    return [p for p in parts if p]


# ===================== القوائم (Inline Keyboards) =====================
def kb_main(user):
    fmt = "🎧 ملف صوتي MP3" if user.get("format") == "audio" else "🎙️ رسالة صوتية Voice"
    auto = "✅ مفعّل" if user.get("auto", True) else "❌ متوقف"
    return [
        [{"text": "🎙️ تحويل نص إلى صوت", "callback_data": "m:tts"}],
        [
            {"text": "👤 الصوت", "callback_data": "m:voice"},
            {"text": "⚡ السرعة", "callback_data": "m:speed"},
        ],
        [{"text": "📤 الإرسال: " + fmt, "callback_data": "m:fmt"}],
        [{"text": "🔄 التحويل التلقائي: " + auto, "callback_data": "m:auto"}],
        [
            {"text": "▶️ معاينة الصوت", "callback_data": "m:preview"},
            {"text": "ℹ️ إعداداتي", "callback_data": "m:me"},
        ],
    ]


def kb_voice(user):
    rows = []
    for vid in user.get("voices", [DEFAULT_VOICE_ID]):
        mark = "✅ " if vid == user.get("voice_id") else "🔊 "
        label = mark + ("الافتراضي" if vid == DEFAULT_VOICE_ID else vid[-8:])
        rows.append([{"text": label, "callback_data": "v:" + vid}])
    rows.append([{"text": "➕ إضافة صوت (reference_id)", "callback_data": "m:voiceadd"}])
    rows.append([{"text": "🔙 رجوع", "callback_data": "m:main"}])
    return rows


def kb_speed(user):
    cur = float(user.get("speed", 1.0))
    row = []
    rows = []
    for s in SPEEDS:
        label = ("✅ " if abs(s - cur) < 0.001 else "") + f"{s:g}x"
        row.append({"text": label, "callback_data": f"s:{s:g}"})
        if len(row) == 4:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    rows.append([{"text": "🔙 رجوع", "callback_data": "m:main"}])
    return rows


def main_text(user):
    fmt = "ملف MP3" if user.get("format") == "audio" else "رسالة صوتية Voice"
    auto = "مفعّل" if user.get("auto", True) else "متوقف"
    return (
        "🎙️ <b>بوت زاكا للصوت</b>\n\n"
        "يحوّل أي نص إلى صوت بشري — أرسل النص مباشرة أو اختر من الأزرار تحت.\n\n"
        f"👤 الصوت: <code>{esc(user.get('voice_id'))}</code>\n"
        f"⚡ السرعة: <b>{user.get('speed', 1.0):g}x</b>\n"
        f"📤 صيغة الإرسال: <b>{fmt}</b>\n"
        f"🔄 التحويل التلقائي: <b>{auto}</b>"
    )


HELP_TEXT = (
    "🎙️ <b>بوت زاكا للصوت</b>\n\n"
    "أرسل أي نص → يتحول فوراً إلى رسالة صوتية.\n\n"
    "<b>الأوامر:</b>\n"
    "/menu — القائمة الرئيسية\n"
    "/voice <code>&lt;id&gt;</code> — تغيير الصوت\n"
    "/voice default — رجوع للصوت الافتراضي\n"
    "/speed <code>0.5-2.0</code> — سرعة الكلام\n"
    "/tts <code>النص</code> — تحويل نص فوراً\n"
    "/me — إعداداتك الحالية\n"
    "/help — هذه القائمة"
)


# ===================== المنطق الرئيسي =====================
def do_tts(chat_id, uid, text, reply_to=None, reply_markup=None):
    """يحوّل النص لصوت ويرسله حسب صيغة المستخدم."""
    user = get_user(uid)

    if len(text) > MAX_TEXT_PER_MESSAGE:
        text = text[:MAX_TEXT_PER_MESSAGE]
        send_text(chat_id, "⚠️ النص طويل، قصيته لأول 6000 حرف.")

    parts = split_text(text)
    if not parts:
        return

    send_action(chat_id, "record_voice")
    ok_any = False
    for i, part in enumerate(parts, 1):
        audio = fish_tts(part, user["voice_id"], user.get("speed", 1.0))
        if not audio:
            send_text(chat_id, f"❌ تعذّر توليد الصوت للجزء {i} من {len(parts)}. جرّب مرة ثانية.", reply_to)
            continue
        if user.get("format") == "audio":
            res = send_audio_file(chat_id, audio, reply_to if i == 1 else None, title=f"Zaka Voice {i}")
            if not res.get("ok"):
                res = send_voice(chat_id, audio, reply_to if i == 1 else None)
        else:
            res = send_voice(chat_id, audio, reply_to if i == 1 else None)
            if not res.get("ok"):
                res = send_audio_file(chat_id, audio, reply_to if i == 1 else None, title=f"Zaka Voice {i}")
        if res.get("ok"):
            ok_any = True
        time.sleep(0.4)

    if ok_any:
        user["count"] = int(user.get("count", 0)) + len(parts)
        save_settings(SETTINGS)


def handle_message(msg):
    chat_id = msg["chat"]["id"]
    uid = msg["from"]["id"]
    reply_to = msg["message_id"]
    text = (msg.get("text") or msg.get("caption") or "").strip()
    user = get_user(uid)

    if not text:
        if msg.get("voice") or msg.get("audio"):
            send_text(chat_id, "أرسل لي <b>نصاً</b> وأنا أحوّله لصوت 🎙️", reply_to, kb_main(user))
        return

    # ===== انتظار إدخال صوت جديد =====
    if user.get("await") == "voice_id" and not text.startswith("/"):
        vid = text.split()[0].strip()
        if not re.fullmatch(r"[A-Za-z0-9_\-]{8,64}", vid):
            send_text(chat_id, "❌ هذا مو reference_id صحيح. أرسل المعرّف مثل:\n<code>6843639bb79c4b0ba2c15307280465ca</code>", reply_to)
            return
        if vid not in user.setdefault("voices", []):
            user["voices"].append(vid)
        user["voice_id"] = vid
        user.pop("await", None)
        save_settings(SETTINGS)
        send_text(chat_id, f"✅ انحفظ الصوت الجديد:<code>{esc(vid)}</code>", reply_to, kb_voice(user))
        return

    if text.startswith("/"):
        parts = text.split(maxsplit=1)
        cmd = parts[0].split("@")[0].lower()
        arg = parts[1].strip() if len(parts) > 1 else ""

        if cmd in ("/start", "/menu"):
            send_text(chat_id, main_text(user), reply_to, kb_main(user))
            return

        if cmd == "/help":
            send_text(chat_id, HELP_TEXT, reply_to, kb_main(user))
            return

        if cmd == "/voice":
            if not arg:
                send_text(chat_id, f"الصوت الحالي: <code>{esc(user['voice_id'])}</code>", reply_to, kb_voice(user))
            elif arg.lower() in ("default", "افتراضي"):
                user["voice_id"] = DEFAULT_VOICE_ID
                save_settings(SETTINGS)
                send_text(chat_id, "✅ رجّعت الصوت الافتراضي.", reply_to, kb_voice(user))
            else:
                vid = arg.split()[0]
                if vid not in user.setdefault("voices", []):
                    user["voices"].append(vid)
                user["voice_id"] = vid
                save_settings(SETTINGS)
                send_text(chat_id, f"✅ انحفظ الصوت الجديد:\n<code>{esc(vid)}</code>", reply_to, kb_voice(user))
            return

        if cmd == "/speed":
            if not arg:
                send_text(chat_id, f"السرعة الحالية: <b>{user.get('speed', 1.0):g}x</b>", reply_to, kb_speed(user))
                return
            try:
                s = float(arg.split()[0])
                if s < 0.5 or s > 2.0:
                    raise ValueError
                user["speed"] = s
                save_settings(SETTINGS)
                send_text(chat_id, f"✅ السرعة = <b>{s:g}x</b>", reply_to, kb_main(user))
            except Exception:
                send_text(chat_id, "❌ اكتب رقم بين 0.5 و 2.0، مثال: <code>/speed 1.2</code>", reply_to)
            return

        if cmd == "/me":
            send_text(chat_id, kb_me_text(user), reply_to, kb_main(user))
            return

        if cmd == "/tts":
            if not arg:
                user["await"] = "text"
                save_settings(SETTINGS)
                send_text(chat_id, "✍️ أرسل النص الحين وأنا أحوّله لصوت.", reply_to)
                return
            do_tts(chat_id, uid, arg, reply_to)
            return

        send_text(chat_id, "أمر غير معروف. اضغط /menu", reply_to, kb_main(user))
        return

    # ===== نص عادي =====
    if user.get("auto", True) or user.get("await") == "text":
        user.pop("await", None)
        do_tts(chat_id, uid, text, reply_to)
    else:
        send_text(
            chat_id,
            "التحويل التلقائي متوقف. فعّله من القائمة أو استخدم <code>/tts</code>.",
            reply_to,
            kb_main(user),
        )


def kb_me_text(user):
    fmt = "ملف MP3" if user.get("format") == "audio" else "رسالة صوتية Voice"
    auto = "مفعّل" if user.get("auto", True) else "متوقف"
    voices = user.get("voices", [DEFAULT_VOICE_ID])
    return (
        "ℹ️ <b>إعداداتك</b>\n\n"
        f"👤 الصوت: <code>{esc(user.get('voice_id'))}</code>\n"
        f"🎚️ الأصوات المحفوظة: <b>{len(voices)}</b>\n"
        f"⚡ السرعة: <b>{user.get('speed', 1.0):g}x</b>\n"
        f"📤 صيغة الإرسال: <b>{fmt}</b>\n"
        f"🔄 التحويل التلقائي: <b>{auto}</b>\n"
        f"🔊 عدد المقاطع المولّدة: <b>{user.get('count', 0)}</b>"
    )


def handle_callback(cq):
    uid = cq["from"]["id"]
    msg = cq["message"]
    chat_id = msg["chat"]["id"]
    mid = msg["message_id"]
    data = cq.get("data", "")

    answer_cb(cq["id"])
    user = get_user(uid)

    if data == "m:main":
        edit_text(chat_id, mid, main_text(user), kb_main(user))
        return

    if data == "m:tts":
        user["await"] = "text"
        save_settings(SETTINGS)
        edit_text(
            chat_id,
            mid,
            "✍️ <b>أرسل النص الحين</b> وأنا أحوّله إلى صوت بهالصوت:\n"
            f"👤 <code>{esc(user.get('voice_id'))}</code> — ⚡ {user.get('speed', 1.0):g}x\n\n"
            "أو رجّع من القائمة:",
            [[{"text": "🔙 رجوع", "callback_data": "m:main"}]],
        )
        return

    if data == "m:voice":
        edit_text(chat_id, mid, "👤 <b>اختر الصوت:</b>", kb_voice(user))
        return

    if data == "m:voiceadd":
        user["await"] = "voice_id"
        save_settings(SETTINGS)
        edit_text(
            chat_id,
            mid,
            "➕ <b>إضافة صوت جديد</b>\n\n"
            "أرسل <b>reference_id</b> للصوت (من Fish Audio):\n"
            "مثال: <code>6843639bb79c4b0ba2c15307280465ca</code>",
            [[{"text": "🔙 إلغاء", "callback_data": "m:voice"}]],
        )
        return

    if data.startswith("v:"):
        vid = data[2:]
        if vid not in user.setdefault("voices", []):
            user["voices"].append(vid)
        user["voice_id"] = vid
        user.pop("await", None)
        save_settings(SETTINGS)
        edit_text(chat_id, mid, f"✅ <b>تم اختيار الصوت</b>\n<code>{esc(vid)}</code>", kb_voice(user))
        return

    if data == "m:speed":
        edit_text(chat_id, mid, f"⚡ <b>سرعة الكلام</b> — الحالية: {user.get('speed', 1.0):g}x", kb_speed(user))
        return

    if data.startswith("s:"):
        try:
            s = float(data[2:])
            if 0.5 <= s <= 2.0:
                user["speed"] = s
                save_settings(SETTINGS)
        except Exception:
            pass
        edit_text(chat_id, mid, f"⚡ <b>سرعة الكلام</b> — الحالية: {user.get('speed', 1.0):g}x", kb_speed(user))
        return

    if data == "m:fmt":
        user["format"] = "audio" if user.get("format", "voice") == "voice" else "voice"
        save_settings(SETTINGS)
        edit_text(chat_id, mid, main_text(user), kb_main(user))
        return

    if data == "m:auto":
        user["auto"] = not user.get("auto", True)
        save_settings(SETTINGS)
        edit_text(chat_id, mid, main_text(user), kb_main(user))
        return

    if data == "m:preview":
        send_text(chat_id, "🎧 جارٍ توليد معاينة بصوتك الحالي...")
        do_tts(chat_id, uid, PREVIEW_TEXT, reply_to=mid)
        return

    if data == "m:me":
        edit_text(chat_id, mid, kb_me_text(user), kb_main(user))
        return

    edit_text(chat_id, mid, main_text(user), kb_main(user))


def setup_commands():
    cmds = [
        {"command": "menu", "description": "القائمة الرئيسية"},
        {"command": "voice", "description": "تغيير الصوت"},
        {"command": "speed", "description": "سرعة الكلام"},
        {"command": "tts", "description": "تحويل نص إلى صوت"},
        {"command": "me", "description": "إعداداتي"},
        {"command": "help", "description": "المساعدة"},
    ]
    tg("setMyCommands", json={"commands": cmds})


def poll_loop():
    if BOT_TOKEN.startswith("PUT_"):
        print("❌ حط توكن البوت في BOT_TOKEN أولاً (من @BotFather)")
        return
    setup_commands()
    print("✅ البوت شغّال... اضغط Ctrl+C للإيقاف")
    offset = None
    while True:
        try:
            params = {"timeout": 50, "allowed_updates": json.dumps(["message", "edited_message", "callback_query"])}
            if offset:
                params["offset"] = offset
            r = requests.get(f"{TG_API}/getUpdates", params=params, timeout=(10, 70)).json()
            if not r.get("ok"):
                time.sleep(3)
                continue
            for upd in r.get("result", []):
                offset = upd["update_id"] + 1
                try:
                    if upd.get("callback_query"):
                        handle_callback(upd["callback_query"])
                        continue
                    msg = upd.get("message") or upd.get("edited_message")
                    if not msg:
                        continue
                    handle_message(msg)
                except Exception as e:
                    print("handler error:", e)
        except KeyboardInterrupt:
            print("\n👋 تم الإيقاف")
            break
        except Exception:
            time.sleep(2)


if __name__ == "__main__":
    poll_loop()

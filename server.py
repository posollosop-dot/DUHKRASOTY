#!/usr/bin/env python3
"""«Шашлычная №1» — сервер: SQLite-БД, API меню/заказов, админка, статика.
Запуск: python3 server.py  (порт PORT, по умолчанию 8787; PIN админки — ADMIN_PIN, по умолчанию 2026)
"""
import base64
import io
import json
import os
import re
import sqlite3
import sys
import threading
import urllib.request
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "vendor"))
DATA = ROOT / "data"
DB_PATH = DATA / "app.db"
SEED_PATH = ROOT / "seed_menu.json"
ADMIN_PIN = os.environ.get("ADMIN_PIN", "2026")
PORT = int(os.environ.get("PORT", "8787"))

STATUSES = [
    ("received", "Заказ получен"),
    ("confirmed", "Подтверждён"),
    ("cooking", "Готовится на мангале"),
    ("packing", "Упаковывается"),
    ("courier", "Передан курьеру"),
    ("delivered", "Доставлен"),
    ("cancelled", "Отменён"),
]
STATUS_LABEL = dict(STATUSES)

DEFAULT_SETTINGS = {
    "name": "Шашлычная №1",
    "phone": "+7 (910) 254-77-99",
    "pickupAddress": "г. Липецк, проспект 60 лет СССР, 37",
    "hours": "Ежедневно 09:00–21:00",
    "freeFrom": 2500,
    "deliveryNote": "Заказы от 2 500 ₽ доставляем бесплатно по Липецку. Меньшие суммы и адреса за чертой города — по тарифам Яндекс-доставки, точную сумму назовёт оператор при подтверждении.",
    "paymentNote": "Наличными или картой при получении. Онлайн-оплаты на сайте нет — заказ подтверждает оператор по телефону.",
    "cookDefaultMin": 45,
    "publicUrl": "https://shashlik-lipetsk.ru",
}

_lock = threading.Lock()


def now():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def conn():
    c = sqlite3.connect(DB_PATH, check_same_thread=False)
    c.row_factory = sqlite3.Row
    return c


def init_db():
    DATA.mkdir(parents=True, exist_ok=True)
    c = conn()
    c.executescript(
        """
        CREATE TABLE IF NOT EXISTS categories(id TEXT PRIMARY KEY, name TEXT, sort INTEGER);
        CREATE TABLE IF NOT EXISTS products(
          id TEXT PRIMARY KEY, category TEXT, name TEXT, descr TEXT, composition TEXT,
          weight_label TEXT, price REAL, unit TEXT, min_qty REAL, step_qty REAL,
          image TEXT, temp_photo INTEGER DEFAULT 1, is_hit INTEGER DEFAULT 0,
          available INTEGER DEFAULT 1, sort INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, data TEXT);
        CREATE TABLE IF NOT EXISTS orders(
          id INTEGER PRIMARY KEY AUTOINCREMENT, number TEXT, customer_name TEXT, phone TEXT,
          fulfillment TEXT, address_json TEXT, comment TEXT, items_json TEXT,
          subtotal REAL, delivery_fee REAL, delivery_fee_tbd INTEGER, total REAL,
          payment TEXT, desired_time TEXT, status TEXT, cancel_reason TEXT,
          internal_comment TEXT, cook_actual_min INTEGER, created_at TEXT, updated_at TEXT);
        CREATE TABLE IF NOT EXISTS order_history(
          id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER, status TEXT, note TEXT, created_at TEXT);
        CREATE TABLE IF NOT EXISTS audit(
          id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT, details TEXT, created_at TEXT);
        """
    )
    cnt = c.execute("SELECT COUNT(*) FROM products").fetchone()[0]
    if cnt == 0 and SEED_PATH.exists():
        seed = json.loads(SEED_PATH.read_text(encoding="utf-8"))
        for i, cat in enumerate(seed["categories"]):
            c.execute("INSERT OR IGNORE INTO categories VALUES(?,?,?)", (cat["id"], cat["name"], cat.get("sort", i)))
        for i, p in enumerate(seed["products"]):
            c.execute(
                "INSERT OR IGNORE INTO products VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (p["id"], p["cat"], p["name"], p.get("descr", ""), p.get("comp", ""), p.get("weight", ""),
                 p["price"], p.get("unit", "pc"), p.get("min", 1), p.get("step", 1), p.get("img", ""),
                 1, p.get("hit", 0), 1, i),
            )
    if not c.execute("SELECT data FROM settings WHERE id=1").fetchone():
        c.execute("INSERT INTO settings VALUES(1,?)", (json.dumps(DEFAULT_SETTINGS, ensure_ascii=False),))
    c.commit()
    c.close()


def get_settings():
    c = conn()
    row = c.execute("SELECT data FROM settings WHERE id=1").fetchone()
    c.close()
    d = dict(DEFAULT_SETTINGS)
    if row:
        d.update(json.loads(row["data"]))
    return d


def save_settings(d):
    c = conn()
    c.execute("INSERT OR REPLACE INTO settings VALUES(1,?)", (json.dumps(d, ensure_ascii=False),))
    c.commit()
    c.close()


def audit(action, details=""):
    c = conn()
    c.execute("INSERT INTO audit(action,details,created_at) VALUES(?,?,?)", (action, str(details)[:500], now()))
    c.commit()
    c.close()


def prod_dict(r):
    return {
        "id": r["id"], "category": r["category"], "name": r["name"], "descr": r["descr"] or "",
        "composition": r["composition"] or "", "weight": r["weight_label"] or "",
        "price": r["price"], "unit": r["unit"], "min": r["min_qty"], "step": r["step_qty"],
        "image": r["image"] or "", "temp_photo": bool(r["temp_photo"]), "hit": bool(r["is_hit"]),
        "available": bool(r["available"]),
    }


def get_product(pid):
    c = conn()
    r = c.execute("SELECT * FROM products WHERE id=?", (pid,)).fetchone()
    c.close()
    return prod_dict(r) if r else None


def digits(s):
    return re.sub(r"\D", "", str(s or ""))


def telegram_notify(text):
    """Честно: если бот не настроен — configured=false, никакой фиктивной отправки."""
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    chat = os.environ.get("TELEGRAM_CHAT_ID", "")
    if not token or not chat:
        return {"configured": False, "sent": False}
    try:
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/sendMessage",
            data=json.dumps({"chat_id": chat, "text": text}).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return {"configured": True, "sent": resp.status == 200}
    except Exception as e:
        return {"configured": True, "sent": False, "error": str(e)[:200]}


def order_view(r, admin=False):
    items = json.loads(r["items_json"] or "[]")
    addr = json.loads(r["address_json"] or "{}")
    c = conn()
    hist = [dict(x) for x in c.execute(
        "SELECT status,note,created_at FROM order_history WHERE order_id=? ORDER BY id", (r["id"],)).fetchall()]
    c.close()
    v = {
        "id": r["id"], "number": r["number"], "name": r["customer_name"], "phone": r["phone"],
        "fulfillment": r["fulfillment"], "address": addr, "comment": r["comment"] or "",
        "items": items, "subtotal": r["subtotal"], "delivery_fee": r["delivery_fee"],
        "delivery_fee_tbd": bool(r["delivery_fee_tbd"]), "total": r["total"],
        "payment": r["payment"], "desired_time": r["desired_time"], "status": r["status"],
        "status_label": STATUS_LABEL.get(r["status"], r["status"]),
        "cancel_reason": r["cancel_reason"] or "", "created_at": r["created_at"],
        "updated_at": r["updated_at"], "history": hist,
        "statuses": STATUSES,
    }
    if admin:
        v["internal_comment"] = r["internal_comment"] or ""
        v["cook_actual_min"] = r["cook_actual_min"]
    return v


def slugify(s):
    tr = {"а":"a","б":"b","в":"v","г":"g","д":"d","е":"e","ё":"yo","ж":"zh","з":"z","и":"i","й":"y",
          "к":"k","л":"l","м":"m","н":"n","о":"o","п":"p","р":"r","с":"s","т":"t","у":"u","ф":"f",
          "х":"h","ц":"ts","ч":"ch","ш":"sh","щ":"sch","ъ":"","ы":"y","ь":"","э":"e","ю":"yu","я":"ya"}
    out = "".join(tr.get(ch, ch) for ch in str(s).lower())
    out = re.sub(r"[^a-z0-9]+", "-", out).strip("-")
    return out[:48] or "product"


MIME = {".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
        ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".json": "application/json"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def body_json(self):
        ln = int(self.headers.get("Content-Length") or 0)
        if ln <= 0:
            return {}
        raw = self.rfile.read(ln)
        try:
            return json.loads(raw.decode())
        except Exception:
            return {}

    def admin_ok(self):
        return self.headers.get("X-Admin-Pin") == ADMIN_PIN

    # ---------- GET ----------
    def do_GET(self):
        u = urlparse(self.path)
        path, q = u.path, parse_qs(u.query)
        if path in ("/menu", "/menu/"):
            path = "/index.html"
        try:
            if path == "/api/qr.svg":
                return self.api_qr(q)
            if path == "/api/menu":
                return self.api_menu()
            if path == "/api/orders/track":
                return self.api_track(q)
            if path.startswith("/api/admin/"):
                if not self.admin_ok():
                    return self.send_json({"error": "admin pin required"}, 401)
                return self.api_admin_get(path, q)
            if path.startswith("/api/"):
                return self.send_json({"error": "not found"}, 404)
            return self.serve_static(path)
        except BrokenPipeError:
            pass
        except Exception as e:
            return self.send_json({"error": str(e)[:300]}, 500)

    def serve_static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        rel = path.lstrip("/")
        f = (ROOT / rel).resolve()
        if ROOT not in f.parents and f != ROOT:
            return self.send_json({"error": "forbidden"}, 403)
        # только разрешённые зоны
        if not (rel.startswith("assets/") or rel in ("index.html", "qr-card.html", "manifest.webmanifest", "sw.js", "favicon.ico")):
            return self.send_json({"error": "not found"}, 404)
        if not f.is_file():
            return self.send_json({"error": "not found"}, 404)
        data = f.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(f.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=3600" if rel.startswith("assets/") else "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def api_qr(self, q):
        text = (q.get("url", [""])[0] or "").strip()
        if not text:
            text = (get_settings().get("publicUrl") or "").rstrip("/") + "/menu"
        try:
            import segno
            buf = io.BytesIO()
            segno.make_qr(text, error="m").save(buf, kind="svg", scale=6, border=2, dark="#17120d", light="#ffffff")
            data = buf.getvalue()
        except Exception as e:
            return self.send_json({"error": "QR недоступен: " + str(e)[:150]}, 500)
        self.send_response(200)
        self.send_header("Content-Type", "image/svg+xml")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def api_menu(self):
        c = conn()
        cats = [dict(r) for r in c.execute("SELECT * FROM categories ORDER BY sort").fetchall()]
        prods = [prod_dict(r) for r in c.execute(
            "SELECT * FROM products WHERE available=1 ORDER BY sort").fetchall()]
        c.close()
        return self.send_json({"categories": cats, "products": prods, "settings": get_settings()})

    def api_track(self, q):
        number = (q.get("number", [""])[0] or "").strip()
        phone = digits(q.get("phone", [""])[0])
        if not number or len(phone) < 10:
            return self.send_json({"error": "Укажите номер заказа и телефон"}, 400)
        c = conn()
        r = c.execute("SELECT * FROM orders WHERE number=?", (number,)).fetchone()
        c.close()
        if not r or digits(r["phone"])[-10:] != phone[-10:]:
            return self.send_json({"error": "Заказ с таким номером и телефоном не найден"}, 404)
        return self.send_json({"order": order_view(r)})

    def api_admin_get(self, path, q):
        c = conn()
        if path == "/api/admin/session":
            c.close()
            return self.send_json({"ok": True, "telegram": telegram_configured()})
        if path == "/api/admin/orders":
            rows = c.execute("SELECT * FROM orders ORDER BY id DESC LIMIT 200").fetchall()
            c.close()
            return self.send_json({"orders": [order_view(r, admin=True) for r in rows]})
        if path == "/api/admin/products":
            rows = [prod_dict(r) for r in c.execute("SELECT * FROM products ORDER BY sort").fetchall()]
            cats = [dict(r) for r in c.execute("SELECT * FROM categories ORDER BY sort").fetchall()]
            c.close()
            return self.send_json({"products": rows, "categories": cats})
        if path == "/api/admin/settings":
            c.close()
            s = get_settings()
            return self.send_json({"settings": s, "telegram": telegram_configured()})
        if path == "/api/admin/audit":
            rows = [dict(r) for r in c.execute("SELECT * FROM audit ORDER BY id DESC LIMIT 100").fetchall()]
            c.close()
            return self.send_json({"audit": rows})
        if path == "/api/admin/stats":
            out = self.admin_stats(c)
            c.close()
            return self.send_json(out)
        c.close()
        return self.send_json({"error": "not found"}, 404)

    def admin_stats(self, c):
        today = datetime.now().strftime("%Y-%m-%d")
        rows = c.execute("SELECT * FROM orders").fetchall()
        def is_today(r): return (r["created_at"] or "")[:10] == today
        active = [r for r in rows if r["status"] != "cancelled"]
        today_rows = [r for r in active if is_today(r)]
        revenue_today = sum(r["total"] for r in today_rows)
        popular = {}
        for r in active:
            for it in json.loads(r["items_json"] or "[]"):
                qty = (it.get("qty") or 0)
                if it.get("unit") == "100g":
                    qty = qty / 100.0
                popular[it["name"]] = popular.get(it["name"], 0) + qty
        top = sorted(popular.items(), key=lambda kv: -kv[1])[:5]
        days = []
        for i in range(6, -1, -1):
            d = (datetime.now() - timedelta(days=i)).strftime("%Y-%m-%d")
            dr = [r for r in active if (r["created_at"] or "")[:10] == d]
            days.append({"date": d, "count": len(dr), "revenue": sum(r["total"] for r in dr)})
        return {
            "new": sum(1 for r in rows if r["status"] == "received"),
            "inwork": sum(1 for r in rows if r["status"] in ("confirmed", "cooking", "packing", "courier")),
            "todayCount": len([r for r in rows if is_today(r)]),
            "revenueToday": revenue_today,
            "avgCheck": (revenue_today / len(today_rows)) if today_rows else 0,
            "cancelled": sum(1 for r in rows if r["status"] == "cancelled"),
            "popular": [{"name": n, "qty": q} for n, q in top],
            "last7": days,
        }

    # ---------- POST/PUT/DELETE ----------
    def do_POST(self):
        self.handle_write("POST")

    def do_PUT(self):
        self.handle_write("PUT")

    def do_DELETE(self):
        self.handle_write("DELETE")

    def handle_write(self, method):
        u = urlparse(self.path)
        path = u.path
        try:
            if path == "/api/orders" and method == "POST":
                return self.create_order()
            if path.startswith("/api/admin/"):
                if not self.admin_ok():
                    return self.send_json({"error": "admin pin required"}, 401)
                return self.api_admin_write(method, path)
            return self.send_json({"error": "not found"}, 404)
        except BrokenPipeError:
            pass
        except Exception as e:
            return self.send_json({"error": str(e)[:300]}, 500)

    def create_order(self):
        b = self.body_json()
        cust = b.get("customer") or {}
        name = (cust.get("name") or "").strip()
        phone = (cust.get("phone") or "").strip()
        if len(name) < 2:
            return self.send_json({"error": "Укажите имя"}, 400)
        if len(digits(phone)) < 10:
            return self.send_json({"error": "Укажите телефон полностью"}, 400)
        fulfillment = b.get("fulfillment") or "delivery"
        if fulfillment not in ("delivery", "pickup"):
            return self.send_json({"error": "Неверный способ получения"}, 400)
        addr = b.get("address") or {}
        if fulfillment == "delivery" and not ((addr.get("street") or "").strip() and (addr.get("house") or "").strip()):
            return self.send_json({"error": "Для доставки укажите улицу и номер дома"}, 400)
        items_in = b.get("items") or []
        if not items_in:
            return self.send_json({"error": "Корзина пуста"}, 400)
        settings = get_settings()
        items, subtotal = [], 0.0
        for li in items_in:
            p = get_product(li.get("pid", ""))
            if not p or not p["available"]:
                return self.send_json({"error": f"Товар недоступен: {li.get('pid')}"}, 400)
            qty = li.get("qty")
            try:
                qty = float(qty)
            except Exception:
                return self.send_json({"error": "Некорректное количество"}, 400)
            if p["unit"] == "100g":
                if qty < p["min"] or qty % 100 != 0:
                    return self.send_json({"error": f"«{p['name']}»: минимум {int(p['min'])} г, шаг 100 г"}, 400)
                eff_price = p["price"] * qty / 100.0
                qty_label = f"{int(qty)} г"
            else:
                if qty < 1 or qty != int(qty):
                    return self.send_json({"error": f"«{p['name']}»: количество — целое число от 1"}, 400)
                qty = int(qty)
                eff_price = p["price"] * qty
                qty_label = f"{qty} шт."
            extras, extras_sum = [], 0.0
            for ex in li.get("extras") or []:
                ep = get_product(ex.get("pid", ""))
                if not ep or not ep["available"]:
                    return self.send_json({"error": "Доп. позиция недоступна"}, 400)
                eq = int(ex.get("qty") or 1)
                if eq < 1:
                    eq = 1
                extras.append({"pid": ep["id"], "name": ep["name"], "price": ep["price"], "qty": eq, "weight": ep["weight"]})
                extras_sum += ep["price"] * eq
            line_total = eff_price + extras_sum
            subtotal += line_total
            items.append({
                "pid": p["id"], "name": p["name"], "unit": p["unit"], "qty": qty, "qty_label": qty_label,
                "price": p["price"], "effective": eff_price, "weight": p["weight"],
                "extras": extras, "comment": (li.get("comment") or "").strip()[:300], "total": line_total,
            })
        free_from = float(settings.get("freeFrom") or 0)
        if fulfillment == "pickup":
            fee, tbd = 0, False
        elif subtotal >= free_from:
            fee, tbd = 0, False
        else:
            fee, tbd = None, True
        total = subtotal + (fee or 0)
        desired = (b.get("desiredTime") or "asap")[:30]
        payment = b.get("payment") or "card_on_delivery"
        if payment not in ("card_on_delivery", "cash_on_delivery"):
            return self.send_json({"error": "Доступна только оплата при получении"}, 400)
        with _lock:
            c = conn()
            cur = c.execute(
                """INSERT INTO orders(customer_name,phone,fulfillment,address_json,comment,items_json,
                   subtotal,delivery_fee,delivery_fee_tbd,total,payment,desired_time,status,created_at,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (name, phone, fulfillment, json.dumps(addr, ensure_ascii=False), (b.get("comment") or "").strip()[:500],
                 json.dumps(items, ensure_ascii=False), subtotal, fee, 1 if tbd else 0, total,
                 payment, desired, "received", now(), now()))
            oid = cur.lastrowid
            number = str(oid)
            c.execute("UPDATE orders SET number=? WHERE id=?", (number, oid))
            c.execute("INSERT INTO order_history(order_id,status,note,created_at) VALUES(?,?,?,?)",
                      (oid, "received", "Заказ создан на сайте", now()))
            c.commit()
            r = c.execute("SELECT * FROM orders WHERE id=?", (oid,)).fetchone()
            c.close()
        audit("order_created", f"Заказ №{number} на {total:.0f} ₽")
        tg = telegram_notify(f"Новый заказ №{number}\n{name}, {phone}\n{fulfillment} · {total:.0f} ₽\n" +
                             "\n".join(f"• {i['name']} × {i['qty_label']}" for i in items))
        return self.send_json({"order": order_view(r), "telegram": tg})

    def api_admin_write(self, method, path):
        m = re.match(r"^/api/admin/orders/(\d+)/(status|cancel|fields)$", path)
        if m:
            oid = int(m.group(1))
            action = m.group(2)
            b = self.body_json()
            c = conn()
            r = c.execute("SELECT * FROM orders WHERE id=?", (oid,)).fetchone()
            if not r:
                c.close()
                return self.send_json({"error": "order not found"}, 404)
            if action == "fields":
                c.execute("UPDATE orders SET internal_comment=?, cook_actual_min=?, updated_at=? WHERE id=?",
                          ((b.get("internal_comment") or "")[:500],
                           int(b["cook_actual_min"]) if str(b.get("cook_actual_min") or "").isdigit() else None,
                           now(), oid))
                c.commit()
                audit("order_fields", f"Заказ №{r['number']}")
            else:
                if action == "cancel":
                    status, reason = "cancelled", (b.get("reason") or "без указания причины")
                else:
                    status = b.get("status") or ""
                    reason = (b.get("note") or "")
                    if status not in STATUS_LABEL:
                        c.close()
                        return self.send_json({"error": "bad status"}, 400)
                c.execute("UPDATE orders SET status=?, cancel_reason=?, updated_at=? WHERE id=?",
                          (status, reason[:300] if status == "cancelled" else r["cancel_reason"], now(), oid))
                c.execute("INSERT INTO order_history(order_id,status,note,created_at) VALUES(?,?,?,?)",
                          (oid, status, reason[:300], now()))
                c.commit()
                audit("order_status", f"Заказ №{r['number']} → {status}")
                telegram_notify(f"Заказ №{r['number']}: {STATUS_LABEL.get(status, status)}")
            r2 = c.execute("SELECT * FROM orders WHERE id=?", (oid,)).fetchone()
            c.close()
            return self.send_json({"order": order_view(r2, admin=True)})
        if path == "/api/admin/settings" and method in ("PUT", "POST"):
            b = self.body_json()
            s = get_settings()
            for k in ("name", "phone", "pickupAddress", "hours", "deliveryNote", "paymentNote", "publicUrl"):
                if k in b:
                    s[k] = str(b[k])[:500]
            if "freeFrom" in b:
                s["freeFrom"] = float(b["freeFrom"])
            if "cookDefaultMin" in b:
                s["cookDefaultMin"] = int(b["cookDefaultMin"])
            save_settings(s)
            audit("settings_updated", "Настройки заведения")
            return self.send_json({"settings": s, "telegram": telegram_configured()})
        if path == "/api/admin/upload" and method == "POST":
            return self.admin_upload()
        # products CRUD
        m2 = re.match(r"^/api/admin/products(?:/([\w-]+))?$", path)
        if m2:
            return self.admin_products(method, m2.group(1))
        return self.send_json({"error": "not found"}, 404)

    def admin_upload(self):
        b = self.body_json()
        name = re.sub(r"[^a-zA-Z0-9._-]", "_", b.get("name") or "photo.jpg")
        if "." not in name:
            name += ".jpg"
        ext = name.rsplit(".", 1)[-1].lower()
        if ext not in ("jpg", "jpeg", "png", "webp", "gif"):
            return self.send_json({"error": "Разрешены только картинки jpg/png/webp/gif"}, 400)
        try:
            data = base64.b64decode(b.get("data") or "")
        except Exception:
            return self.send_json({"error": "bad base64"}, 400)
        if not data or len(data) > 3_000_000:
            return self.send_json({"error": "Файл пустой или больше 3 МБ"}, 400)
        folder = ROOT / "assets" / "food"
        folder.mkdir(parents=True, exist_ok=True)
        base, target, i = name, folder / name, 1
        while target.exists():
            stem = base.rsplit(".", 1)[0]
            target = folder / f"{stem}-{i}.{ext}"
            i += 1
        target.write_bytes(data)
        audit("photo_uploaded", target.name)
        return self.send_json({"url": "/assets/food/" + target.name})

    def admin_products(self, method, pid):
        if method == "DELETE" and pid:
            c = conn()
            c.execute("DELETE FROM products WHERE id=?", (pid,))
            c.commit()
            c.close()
            audit("product_deleted", pid)
            return self.send_json({"ok": True})
        b = self.body_json()
        c = conn()
        cats = [r[0] for r in c.execute("SELECT id FROM categories").fetchall()]
        cat = b.get("category") or (cats[0] if cats else "sets")
        if cat not in cats:
            c.close()
            return self.send_json({"error": "bad category"}, 400)
        name = (b.get("name") or "").strip()
        if len(name) < 2:
            c.close()
            return self.send_json({"error": "Укажите название"}, 400)
        try:
            price = float(b.get("price"))
        except Exception:
            c.close()
            return self.send_json({"error": "Некорректная цена"}, 400)
        unit = "100g" if b.get("unit") == "100g" else "pc"
        vals = (cat, name, (b.get("descr") or "")[:600], (b.get("composition") or "")[:1200],
                (b.get("weight") or "")[:60], price, unit,
                float(b.get("min") or (200 if unit == "100g" else 1)),
                float(b.get("step") or (100 if unit == "100g" else 1)),
                (b.get("image") or "")[:300], 0 if (b.get("image") or "").startswith("/assets/food/") and not b.get("temp_photo") else (1 if b.get("temp_photo") else 0),
                1 if b.get("hit") else 0, 0 if b.get("available") is False else 1)
        if method == "POST":
            new_id = slugify(name)
            base = new_id
            i = 2
            while c.execute("SELECT 1 FROM products WHERE id=?", (new_id,)).fetchone():
                new_id = f"{base}-{i}"
                i += 1
            mx = c.execute("SELECT COALESCE(MAX(sort),0) FROM products").fetchone()[0]
            c.execute("INSERT INTO products VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                      (new_id,) + vals + (mx + 1,))
            pid = new_id
        else:
            if not pid:
                c.close()
                return self.send_json({"error": "id required"}, 400)
            c.execute("""UPDATE products SET category=?,name=?,descr=?,composition=?,weight_label=?,
                         price=?,unit=?,min_qty=?,step_qty=?,image=?,temp_photo=?,is_hit=?,available=? WHERE id=?""",
                      vals + (pid,))
        c.commit()
        r = prod_dict(c.execute("SELECT * FROM products WHERE id=?", (pid,)).fetchone())
        c.close()
        audit("product_saved", f"{pid} {name} {price}")
        return self.send_json({"product": r})


def telegram_configured():
    return bool(os.environ.get("TELEGRAM_BOT_TOKEN") and os.environ.get("TELEGRAM_CHAT_ID"))


if __name__ == "__main__":
    init_db()
    print(f"Шашлычная №1 server on http://0.0.0.0:{PORT} (admin PIN from ADMIN_PIN env, default 2026)")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()

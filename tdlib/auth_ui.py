"""Local UI for TDLib sign-in. Telegram login links stay in memory."""

import getpass

from delivery import PilotError


def login_method():
    while True:
        choice = input("Вхід: Enter — QR з телефона, 2 — номер і код, 0 — вийти: ").strip()
        if choice in ("", "1"):
            return "qr"
        if choice == "2":
            return "phone"
        if choice == "0":
            raise KeyboardInterrupt


def account_password(details, *, allow_account_switch):
    print("Telegram просить хмарний пароль двоетапної перевірки цього акаунта. "
          "Код входу з повідомлення та PIN блокування застосунку вводяться в інших місцях.")
    hint = "".join(c for c in details.get("password_hint", "") if c.isprintable())[:128]
    if hint:
        print("Підказка Telegram:", hint)
    if details.get("has_recovery_email_address"):
        print("Для акаунта налаштована пошта відновлення. Якщо забув пароль, перевір "
              "у застосунку Telegram варіант «Забули пароль?» для цієї пошти.")
    else:
        print("За даними Telegram, пошту відновлення для цього акаунта не налаштовано.")
    print("Якщо пароль невідомий, натисни Ctrl+C і відкрий на телефоні запасний акаунт → "
          "Налаштування → Приватність і безпека → Двоетапна перевірка. "
          "Збережи активний сеанс на телефоні.")
    if allow_account_switch:
        while True:
            choice = input("Enter — ввести хмарний пароль; 2 — обрати інший акаунт "
                           "через QR; 0 — вийти: ").strip()
            if choice == "":
                break
            if choice == "2":
                print("Вибери запасний акаунт на телефоні перед скануванням. "
                      "Якщо він має двоетапну перевірку, Telegram попросить його пароль.")
                return None
            if choice == "0":
                raise KeyboardInterrupt
    value = getpass.getpass("Хмарний пароль (ввід прихований): ")
    if not value:
        raise PilotError("Вхід зупинено. Порожній пароль не надсилався.")
    return value


class QrWindow:
    """Show the exact native login token locally, without terminal scrollback or an image file."""

    def __init__(self):
        try:
            import qrcode
            import tkinter as tk
        except ImportError:
            raise PilotError("Для QR потрібні qrcode та tkinter. Скористайся входом за номером.") from None
        self.tk = tk
        self.qrcode = qrcode
        try:
            self.root = tk.Tk()
        except tk.TclError:
            raise PilotError("Windows не вдалося відкрити вікно QR. Скористайся входом за номером.") from None
        self.root.withdraw()
        self.root.title("WOS staging — вхід через Telegram")
        self.root.resizable(False, False)
        self.cancelled = False
        self.root.protocol("WM_DELETE_WINDOW", self.cancel)
        tk.Label(self.root, text="Запасний акаунт → Налаштування → Пристрої → Підключити пристрій",
                 padx=10, pady=10).pack()
        self.label = tk.Label(self.root, borderwidth=0, highlightthickness=0)
        self.label.pack(padx=8, pady=8)

    def show(self, link):
        if not isinstance(link, str) or not link.startswith("tg://login?token=") or len(link) > 512:
            raise PilotError("Telegram надіслав нерозпізнаний формат QR-входу.")
        qr = self.qrcode.QRCode(border=4)
        qr.add_data(link)
        matrix = qr.get_matrix()
        size = len(matrix)
        image = self.tk.PhotoImage(master=self.root, width=size, height=size)
        image.put(" ".join("{" + " ".join("black" if bit else "white" for bit in row) + "}"
                           for row in matrix))
        self.image = image.zoom(6)
        self.label.configure(image=self.image)
        self.root.deiconify()
        self.pump()

    def pump(self):
        self.root.update()
        if self.cancelled:
            raise KeyboardInterrupt

    def cancel(self):
        self.cancelled = True
        self.root.withdraw()

    def close(self):
        self.root.destroy()

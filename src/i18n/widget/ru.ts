/**
 * Russian widget strings. **Machine-seeded: no native speaker has reviewed this
 * file yet.** It is reachable only through an explicit `data-lang="ru"` until one
 * does — see the `status` note in src/i18n/index.ts.
 *
 * Register conventions, so a reviewer can check them at a glance:
 *
 *   - **Infinitive for buttons and actions** — "Сохранить", "Отменить",
 *     "Ответить". That is the convention of Russian interface copy, and it
 *     needs no pronoun.
 *   - **Polite plural imperative where a sentence must address the reader** —
 *     "Обновите страницу и попробуйте снова." A comment box under someone
 *     else's blog post has no basis for "ты".
 *   - **Impersonal phrasing for notices** — "Не удалось загрузить комментарии."
 *
 * **Plurals need three forms, not two.** `Intl.PluralRules("ru")` returns
 * `one` (1, 21, 31…), `few` (2–4, 22–24…) and `many` (0, 5–20, 25–30…) for
 * integers and never `other`. Every plural key carries all three; `other` is
 * for fractions only and uses the genitive singular. Do not delete a form.
 *
 * See src/i18n/widget/index.ts: missing keys render English, so removing a bad
 * line here is a safe correction, not a regression.
 */
import type { WidgetTable } from "./index";

export const ru = {
	// ── Composer ────────────────────────────────────────────────────────────
	"w.toolbar": "Форматирование",
	"w.md.bold": "Жирный",
	"w.md.italic": "Курсив",
	"w.md.link": "Ссылка",
	"w.md.code": "Код в строке",
	"w.md.quote": "Цитата",
	"w.md.list": "Маркированный список",
	"w.md.ph.bold": "жирный текст",
	"w.md.ph.italic": "курсив",
	"w.md.ph.link": "текст",
	"w.md.ph.code": "код",
	"w.tab.write": "Текст",
	"w.tab.preview": "Просмотр",
	"w.tab.list": "Режим редактирования",
	// "Markdown" is a proper noun and stays as is.
	"w.md_hint": "Поддерживается форматирование Markdown",
	"w.kbd_hint": "⌘/Ctrl + Enter — отправить",
	// 1 символ, 2 символа, 5 символов; `other` (fractions) takes the genitive
	// singular. The verb agrees: "Остался" (one), "Осталось" (few/many).
	"w.count_left": {
		one: "Остался {n} символ",
		few: "Осталось {n} символа",
		many: "Осталось {n} символов",
		other: "Осталось {n} символа",
	},
	"w.count_over": {
		one: "Превышение на {n} символ",
		few: "Превышение на {n} символа",
		many: "Превышение на {n} символов",
		other: "Превышение на {n} символа",
	},
	"w.preview.empty": "Пока нечего показать.",
	"w.preview.loading": "Загрузка предпросмотра…",
	"w.preview.failed": "Не удалось загрузить предпросмотр. Попробуйте снова.",
	"w.name_ph": "Имя",
	"w.forget_me": "Это не вы? Очистить сохранённые данные",
	"w.body_ph": "Написать комментарий…",
	// example.com is the RFC-2606 reserved example domain; a translated
	// lookalike would be somebody's real domain.
	"w.email_ph": "you@example.com",
	"w.email_label": "Адрес электронной почты",
	"w.notify": "Сообщать о новых комментариях по почте",
	"w.post_comment": "Отправить комментарий",
	"w.post_reply": "Отправить ответ",
	"w.post_as_staff": "Отправить от имени команды",
	"w.reply_ph": "Ответ для @{name}…",
	"w.edit_ph": "Редактировать комментарий…",
	"w.loading": "Загрузка…",
	"w.save": "Сохранить",
	"w.cancel": "Отменить",
	"w.posted": "Комментарий отправлен",

	// ── Anti-spam ───────────────────────────────────────────────────────────
	"w.ts.title": "Проверка на спам",
	"w.ts.checking": "Проверка…",
	"w.ts.interactive": "Пройдите проверку выше и отправьте снова.",
	"w.ts.timeout":
		"Проверка на спам не загрузилась. Проверьте подключение или обновите страницу.",
	"w.ts.retrying":
		"Проверка на спам столкнулась с ошибкой и повторяется. Отправьте снова через минуту.",
	"w.ts.failed":
		"Не удалось загрузить проверку на спам. Обновите страницу; если ошибка повторяется, владельцу сайта стоит проверить доступность https://challenges.cloudflare.com.",

	// ── A comment ───────────────────────────────────────────────────────────
	"w.verified": "подтверждён",
	"w.signed_in_with": "Вход через {provider}",
	"w.edited": "· изменён",
	"w.pinned": "закреплён",
	"w.staff": "Команда",
	"w.pending": "Ожидает проверки",
	"w.removed_by_mod": "[удалён модератором]",
	"w.deleted": "[удалён]",
	"w.lowscore.hide": "Скрыть комментарий",
	"w.lowscore.show": "Комментарий скрыт (низкий рейтинг) — показать",
	"w.reply": "Ответить",
	"w.edit": "Изменить",
	// "осталось: 4 мин" — `{time}` arrives already formatted by Intl, unit
	// included. The colon keeps the verb from having to agree with a number
	// this file cannot see.
	"w.edit_left": "осталось: {time}",
	"w.edit_last_minute": "осталось меньше минуты",
	"w.edit_expired": "Время на редактирование истекло.",
	"w.edit_load_failed": "Не удалось загрузить комментарий для редактирования.",
	"w.session_expired": "Сеанс завершён. Войдите снова или отправьте как гость.",
	"w.delete": "Удалить",
	"w.delete_done": "Комментарий удалён",
	"w.report": "Пожаловаться",
	"w.reported": "Жалоба отправлена, спасибо",
	"w.undo": "Отменить",

	// ── Votes and reactions ─────────────────────────────────────────────────
	"w.vote.up": "Голосовать за",
	"w.vote.down": "Голосовать против",
	"w.page.helpful": "Было полезно?",
	"w.page.up": "Отметить страницу как полезную",
	"w.page.down": "Отметить страницу как бесполезную",
	"w.page.react_prompt": "Ваша реакция",
	"w.react.fire": "Блестяще",
	"w.react.love": "Нравится",
	"w.react.wow": "Ого",
	"w.react.laugh": "Смешно",
	"w.react.hmm": "Хм",
	"w.react.cry": "Грустно",
	// "Согласен" would force a gender; the present-tense verb does not.
	"w.react.thumbsup": "Поддерживаю",
	"w.react.party": "Ура",
	"w.react.eyes": "Слежу",
	"w.react.thanks": "Спасибо",
	"w.react.rocket": "Круто",
	"w.react.hundred": "Точно",

	// ── The thread ──────────────────────────────────────────────────────────
	// 1 ответ / 2 ответа / 5 ответов.
	"w.replies": {
		one: "{n} ответ",
		few: "{n} ответа",
		many: "{n} ответов",
		other: "{n} ответа",
	},
	"w.more_replies": {
		one: "Показать ещё {n} ответ",
		few: "Показать ещё {n} ответа",
		many: "Показать ещё {n} ответов",
		other: "Показать ещё {n} ответа",
	},
	"w.collapse_all": "Свернуть все",
	"w.expand_all": "Развернуть все",
	"w.loading_comments": "Загрузка комментариев",
	"w.permalink": "Постоянная ссылка на комментарий @{name}, {time}",
	"w.permalink_missing": "Этот комментарий недоступен.",
	"w.region": "Комментарии",
	"w.empty.open": "Оставьте первый комментарий.",
	"w.empty.closed": "Комментариев пока нет.",
	"w.closed.post": "Комментарии к этой записи закрыты.",
	"w.closed.aged": "Эта ветка закрыта для новых комментариев.",
	"w.closed.sunset": "Приём комментариев завершён.",
	"w.closed.other": "Комментарии закрыты.",
	"w.sort_by": "Сортировка: {control}",
	"w.sort.new": "Новые",
	"w.sort.old": "Старые",
	"w.sort.top": "Лучшие",
	"w.subscribe": "Сообщать по почте о новых комментариях к этой записи",
	"w.subscribe.submit": "Подписаться",
	"w.subscribe.done": "Проверьте почту, чтобы подтвердить подписку.",
	"w.subscribe.failed": "Не удалось оформить подписку. Попробуйте снова.",
	"w.subscribe.ratelimit": "Слишком много запросов. Попробуйте позже.",
	"w.subscribe.awaiting": "Подтвердите письмо или нажмите, чтобы отменить",
	"w.unsubscribe": "Не сообщать по почте о новых комментариях к этой записи",
	"w.unsubscribe.done": "Уведомления об этой ветке больше не будут приходить.",
	"w.unsubscribe.failed": "Не удалось отписаться. Попробуйте снова.",
	"w.unsubscribe.row": "Отписаться",
	"w.unsubscribed": "Подписка отменена",
	"w.manage": "Управление подписками",
	"w.manage.empty": "Нет отслеживаемых веток.",
	"w.manage.failed": "Не удалось загрузить подписки.",
	"w.load_more": "Загрузить более ранние комментарии",
	"w.load_more_failed": "Не удалось загрузить ещё: {detail}",
	"w.retry": "Повторить",

	// ── Identity ────────────────────────────────────────────────────────────
	"w.posting_as": "Вы пишете как {name}",
	"w.sign_out": "Выйти",
	"w.signin_prompt": "Войдите, чтобы получить отметку подтверждения:",
	"w.signin_popup_blocked":
		"Браузер заблокировал окно входа. Разрешите всплывающие окна для этой страницы и попробуйте снова.",
	"w.signin_failed": "Вход не завершён. Попробуйте снова.",

	// ── Load failures ───────────────────────────────────────────────────────
	"w.err.transient": "Комментарии временно недоступны. Загляните через несколько минут.",
	"w.err.generic": "Не удалось загрузить комментарии.",
	"w.err.network": "Не удалось связаться с сервером. Проверьте подключение и попробуйте снова.",
	"w.err.action": "Что-то пошло не так. Попробуйте снова.",

	// ── Attribution ─────────────────────────────────────────────────────────
	// "Garrul" is a product name and stays untranslated inside {link}.
	"w.powered_by": "Комментарии на {link}",
	// Image uploads
	"upload.attach": "Прикрепить изображение",
	"upload.uploading": "Загрузка изображения…",
	"upload.too_large": "Изображение больше {max} МБ.",
	"upload.bad_type": "Можно прикреплять только изображения JPEG, PNG, WebP и GIF.",
	// After a colon, so the noun never agrees with a number it cannot see.
	"upload.too_many": "Слишком много изображений (максимум: {max}).",
	"upload.rate_limited": "Слишком много загрузок. Попробуйте позже.",
	"upload.failed": "Не удалось загрузить изображение.",
} satisfies WidgetTable;

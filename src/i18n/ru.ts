/**
 * Russian server strings. **Machine-seeded: no native speaker has reviewed this
 * file yet.** Reachable only through an explicit `data-lang="ru"` until one does.
 *
 * Covers the surfaces a reader sees: API error bodies (the widget renders them
 * verbatim), the subscription pages, email copy and the Atom feed.
 * `telegram.*` is deliberately absent — the bot talks to the operator and
 * renders in English by design (see src/i18n/index.ts). Anything missing falls
 * back to English per key.
 *
 * Register matches src/i18n/widget/ru.ts: infinitive for buttons, polite plural
 * imperative where a sentence addresses the reader, impersonal notices.
 * Quotation marks are «…».
 *
 * **Plurals need three forms.** `Intl.PluralRules("ru")` returns `one` / `few` /
 * `many` for integers and never `other`; `other` covers fractions only.
 */
import type { LocaleTable } from "./index";

export const ru = {
	// Validation / API errors
	"err.body.required": "Текст комментария обязателен.",
	"err.body.too_long": "Комментарий слишком длинный (максимум символов: {max}).",
	"err.post.required": "Не указан идентификатор записи.",
	"err.post.invalid": "Неверный идентификатор записи.",
	"err.parent.not_found": "Родительский комментарий не найден.",
	"err.parent.different_post": "Родительский комментарий относится к другой записи.",
	"err.parent.too_deep":
		"Эта ветка слишком глубоко вложена. Ответьте выше по ветке.",
	"err.name.required": "Укажите имя.",
	"err.name.too_long": "Имя слишком длинное (максимум символов: {max}).",
	"err.name.reserved":
		"Это имя недоступно для анонимных комментариев. Выберите другое имя или войдите.",
	"err.turnstile.required": "Проверка на спам не пройдена. Обновите страницу и попробуйте снова.",
	"err.turnstile.invalid": "Проверка на спам не пройдена. Обновите страницу и попробуйте снова.",
	"err.ratelimit": "Слишком много комментариев — подождите немного и попробуйте снова.",
	"err.honeypot": "Комментарий отклонён.",
	"err.origin.forbidden": "Запрос заблокирован: источник не разрешён.",
	"err.session.expired": "Сеанс истёк. Обновите страницу и попробуйте снова.",
	"err.edit.window_expired": "Время на редактирование истекло.",
	"err.edit.not_author": "Можно редактировать только свои комментарии.",
	"err.delete.not_author": "Можно удалять только свои комментарии.",
	"err.not_found": "Не найдено.",
	"err.banned": "Эта учётная запись заблокирована.",
	"err.staff.forbidden": "Отметить комментарий как командный может только вошедший сотрудник.",
	"err.thread_closed": "Комментарии к этой записи закрыты.",
	// "{max}" counts below sit after a colon, so the noun never has to agree
	// with a number this file cannot see.
	"err.images.too_many": "Слишком много изображений в комментарии (максимум: {max}).",
	"err.images.not_yours":
		"Изображение в этом комментарии загружено не вами или устарело. Загрузите его снова.",
	"err.images.conflict":
		"Изображение из этого комментария только что использовано в другом. Загрузите его снова.",
	"err.internal": "Что-то пошло не так. Попробуйте снова.",

	// Server-rendered UI strings
	"ui.deleted": "[удалён]",
	// 1 комментарий / 2 комментария / 5 комментариев — the classic
	// trap; 11–14 select `many`, 21 selects `one`.
	"ui.comment_count": {
		one: "{count} комментарий",
		few: "{count} комментария",
		many: "{count} комментариев",
		other: "{count} комментария",
	},
	"ui.subscribe.pending": "Проверьте почту, чтобы подтвердить подписку.",
	"ui.subscribe.confirmed": "Подписка подтверждена.",

	// Landing pages for the confirm/unsubscribe links in the email.
	"ui.subscribe.link_expired": "Ссылка устарела или уже использована.",
	"ui.subscribe.confirmed_page":
		"Уведомления о комментариях к «{title}» подтверждены.",
	"ui.subscribe.already_unsubscribed":
		"Вы уже отписаны от уведомлений о комментариях к «{title}».",
	"ui.subscribe.unsubscribed":
		"Вы отписаны от уведомлений о комментариях к «{title}».",
	"ui.subscribe.unsubscribe_confirm":
		"Отписаться от уведомлений о комментариях к «{title}»?",
	"ui.subscribe.unsubscribe_cta": "Да, отписаться",
	"ui.subscribe.unsubscribe_note":
		"Пока ничего не изменилось — подписка действует, пока вы не подтвердите.",
	"ui.subscribe.confirm_prompt":
		"Включить уведомления о комментариях к «{title}»?",
	"ui.subscribe.confirm_cta": "Да, уведомлять",
	"ui.subscribe.confirm_note":
		"Пока ничего не изменилось — уведомления не придут, пока вы не подтвердите.",
	"ui.subscribe.manage_others":
		"Этот адрес также получает уведомления по этим веткам:",
	"ui.subscribe.unsubscribe_row_cta": "Отписаться",
	"ui.subscribe.unsubscribe_all_cta": "Отписаться от всех веток",
	"ui.subscribe.unsubscribed_all":
		"Вы отписаны от уведомлений о комментариях во всех ветках.",

	// Transactional email
	"email.confirm.subject": "Подтвердите подписку на комментарии к {title}",
	"email.confirm.heading": "Подтвердите подписку",
	"email.confirm.intro":
		"Нужно подтвердить подписку на уведомления об ответах к {title}.",
	"email.confirm.ignore":
		"Если это были не вы, просто проигнорируйте письмо — без подтверждения ниже другие письма по этой ветке на этот адрес не придут.",
	"email.confirm.cta": "Подтвердить подписку",
	"email.confirm.paste": "Или вставьте эту ссылку в браузер:",
	"email.digest.subject": "Новые ответы в «{title}»",
	// 1 новый комментарий / 2 новых комментария / 5 новых комментариев: the
	// adjective and the noun both change per form.
	"email.digest.heading": {
		one: "{count} новый комментарий в «{title}»",
		few: "{count} новых комментария в «{title}»",
		many: "{count} новых комментариев в «{title}»",
		other: "{count} нового комментария в «{title}»",
	},
	"email.digest.permalink": "ссылка",
	"email.digest.unsubscribe": "Отписаться от этой ветки",

	// Atom feed
	"feed.title": "Комментарии к {title}",
	// The past tense would force a gender the feed does not know.
	"feed.entry_title": "Комментарий от {author}",
	"feed.site_title": "Последние комментарии",
} satisfies LocaleTable;

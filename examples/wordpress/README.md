# Garrul + WordPress

Two ways to drop Garrul into a WordPress theme. Pick one. Both assume
your Worker is at `https://comments.yourdomain.com`.

## Option A — child theme (recommended)

Edit your child theme's `functions.php` and `comments.php`. This works
on classic and block themes alike.

`functions.php`:

```php
add_action('wp_enqueue_scripts', function () {
    if (is_singular('post')) {
        wp_enqueue_script(
            'garrul',
            'https://comments.yourdomain.com/embed.js',
            [],
            null,
            true   // load in footer
        );
    }
});
```

Replace your theme's `comments.php` with:

```php
<?php
if (post_password_required()) return;
$slug      = get_post_field('post_name', get_the_ID());
$title     = get_the_title();
$url       = get_permalink();
$published = get_post_time('c', true); // ISO 8601, UTC
?>
<section id="comments" class="garrul-wrap">
    <h2>Comments</h2>
    <div
        id="garrul"
        data-slug="<?php echo esc_attr($slug); ?>"
        data-api="https://comments.yourdomain.com"
        data-title="<?php echo esc_attr($title); ?>"
        data-url="<?php echo esc_url($url); ?>"
        data-published="<?php echo esc_attr($published); ?>"
    ></div>
</section>
```

Then disable native WP comments for posts in **Settings → Discussion** so
you don't render two comment forms.

## Option B — plugin-less single-block injection

Skip the child theme. Drop this into a "Custom HTML" block at the bottom
of a post (works for one-off pages or testing):

```html
<div
    id="garrul"
    data-slug="hello-world"
    data-api="https://comments.yourdomain.com"
    data-title="Hello world"
    data-url="https://yourblog.com/hello-world/"
    data-published="2026-09-11T12:00:00Z"
></div>
<script src="https://comments.yourdomain.com/embed.js" defer></script>
```

You'll have to hard-code the slug / URL per post, so this is really only
useful for a single demo page.

## Notes

- **Disable WP comments**: in WP-Admin → Settings → Discussion, uncheck
  "Allow people to submit comments on new posts." For old posts, edit
  them and uncheck "Allow comments" in the Discussion meta-box, or use
  WP-CLI: `wp post update <IDs> --comment_status=closed`.
- Add your WordPress site's origin to `ALLOWED_ORIGINS` in
  `wrangler.toml` (e.g. `https://yourblog.com`).
- The Cloudflare Worker handles all CSRF / spam protection — no
  WordPress nonce wiring needed.
- `data-published` is optional. It anchors age-based auto-close
  (`AUTO_CLOSE_DAYS`) on the post's publish date instead of the first
  comment's time. `get_post_time('c', true)` returns the publish time
  in ISO 8601 as UTC (`2026-09-11T12:00:00+00:00`). The server parses
  either time zone, so the `true` is for consistency with the other
  recipes rather than correctness.
- WordPress core's comment count helpers (`comments_number`,
  `get_comments_number`) won't reflect Garrul comments. If you want the
  count badge in your post list, add `data-garrul-count="<slug>"` to each
  `.comments-link` and load `count.js` once from your theme footer — it
  writes a localized "5 comments" label into each one (see
  `docs/embedding.md`). For custom rendering, fetch
  `GET /api/v1/counts?slugs=a,b,c` yourself.
  The response is `{ "counts": { "a": 12 } }` — slugs with zero comments
  are omitted, so default a missing key to 0.
- To also show page-level engagement (only if you've enabled the
  `page_votes` / `page_reactions` flags), add
  `&include=votes,reactions`. The response then gains
  `votes: { slug: { score_up, score_down } }` and
  `reactions: { slug: { kind: count } }` for the enabled features —
  e.g. render "12 💬 · 30 🔥" from `reactions[slug].fire`. (The 👍 `like`
  kind became 🔥 `fire` in v2.10.0.)

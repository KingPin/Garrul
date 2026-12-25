# Image uploads

Signed-in commenters can attach up to four images to a comment. Garrul stores each image in an R2 bucket that you own. The widget hotlinks the images from a custom domain on that bucket. The Worker never proxies image bytes. R2 is the only storage backend for now.

Anonymous readers cannot upload. Uploading needs a signed-in account.

## Turn it on

1. Run the migrations. Migration `0034_uploads.sql` creates the `uploads` ledger table, and `0035_uploads_release_on_delete.sql` adds the trigger that frees a deleted comment's files.
   ```sh
   npm run migrate -- --remote
   ```
2. Create the bucket.
   ```sh
   npx wrangler r2 bucket create garrul-images
   ```
3. Attach a custom domain to the bucket. Do not use the `r2.dev` URL: it is rate limited and not meant for production traffic. Check the flags with `npx wrangler r2 bucket domain add --help`.
   ```sh
   npx wrangler r2 bucket domain add garrul-images --domain img.example.com --zone-id <zone-id>
   ```
4. Add the binding to `wrangler.toml`. Uncomment the block in `wrangler.example.toml`.
   ```toml
   [[r2_buckets]]
   binding = "IMAGES"
   bucket_name = "garrul-images"
   ```
5. Set `IMAGE_PUBLIC_URL` in `[vars]` to the bucket domain, for example `https://img.example.com`. The value is a bare origin: scheme, host and optional port. Any path is dropped.
6. Deploy the Worker.
7. Open Admin, then Settings, Features tab, and turn on **Image uploads**. The setting is off by default. A change reaches every isolate within 60 seconds.
8. Optional. In the Moderation tab, turn on **Hold image comments** to hold every comment that contains an image for approval. It is off by default. Admins are exempt: their image comments publish at once.

The binding and `IMAGE_PUBLIC_URL` together decide whether Garrul renders and owns images. The **Image uploads** setting only gates uploading. If you turn the setting off, existing images keep rendering.

## Limits

- 2 MiB per image, after the widget compresses it.
- 4 images per comment.
- JPEG, PNG, WebP and GIF. The Worker checks the file's magic bytes, not the name or the declared type.
- Upload rate limit: 3 per 10 seconds and 20 per hour, per user.
- Pending (unattached) uploads: at most 20 per user inside the 23-hour attach window.
- The widget compresses stills in the browser to a 1600 px long edge (WebP at 0.85, JPEG at 0.85 as a fallback). GIFs upload as they are. The compression code is a separate lazy bundle, `embed-upload.js`.
- Upload errors: `413 too_large`, `415 bad_type`, `429 rate_limited`, `500 storage_failed`, and `404 disabled` when uploads are off.

## How it works

Each upload writes one object to R2 under the key `i/<22 characters>.<jpg|png|webp|gif>` and one row to the `uploads` table. The row has no comment yet. A comment that embeds the image claims the row. A row that stays unclaimed is removed, with its object, by the sweep after 24 hours. The sweep runs on the Worker's cron trigger, so keep the `[triggers]` cron from `wrangler.example.toml`.

Garrul serves comments with `<img>` tags that point only at your `IMAGE_PUBLIC_URL` origin. Markdown images that point elsewhere do not render.

## Caching and deletion

Garrul sets `Cache-Control: public, max-age=900` on each object. A deleted image stops being served within 15 minutes of its R2 delete. This holds only if no Cache Rule or Browser Cache TTL override applies to the image domain. If you have one, the image can stay cached for as long as that rule says. Garrul does not purge the cache.

- Deleting a comment (by its author, a moderator or a bulk action) deletes its files from R2. An R2 failure never fails the moderation action. The failure is logged by id and the sweep retries it.
- Restoring a deleted comment restores its text, not its images. Deleting the comment released its files. If the R2 delete failed, the images still show until the next sweep removes them, whether or not the comment was restored.
- Erasing a user without **redact bodies** keeps their attached images, because the comments stay. Erasing with redact bodies marks the comments deleted, and the files go.
- An erased user's unattached uploads go within 24 hours either way.

## Pick the domain once

Pick `IMAGE_PUBLIC_URL` before the first upload and do not change it. Changing it leaves existing comments pointing at the old domain. `npm run rerender` skips comments that already carry the current renderer version, so it does not rewrite them. Editing such a comment detaches its images, because the old origin no longer matches. The sweep then deletes those files 24 hours later. If you must move domains, keep the old domain attached to the bucket.

## Rerender and upgrade

`npm run rerender` renders the images that the ledger attached to each comment. On an install that has uploads, a rerender with no image origin stops before it writes anything. Choose one of these:

- Export `IMAGE_PUBLIC_URL` in the shell that runs the command.
- Pass `--image-origin https://img.example.com`.
- Pass `--no-images` to render without images. This is intended only if you are removing the feature.

`npm run upgrade` accepts neither flag. It runs `npm run rerender -- --remote` itself only when the release marks the renderer `eagerRerender` or you pass `--rerender` to upgrade. Otherwise run the rerender yourself. If the upgrade's rerender fails, upgrade prints a warning and carries on. To avoid the warning, export `IMAGE_PUBLIC_URL` before `npm run upgrade`; the rerender step inherits the environment. To fix it afterwards, run `npm run rerender -- --remote --image-origin https://img.example.com` (or with `IMAGE_PUBLIC_URL` exported), or add `--no-images`.

## Backup

The D1 dump does not contain the image files. Back up the bucket alongside `npm run db:export`, for example with `rclone` or the R2 S3 API.

To restore, restore the bucket first and D1 second. Objects stored after the D1 backup point stay in the bucket, untracked by the ledger. They cost storage but do no harm. You can delete them by hand.

## Content Security Policy

A host site with a strict CSP must add the image domain to `img-src`. See [`embedding.md`](embedding.md). If `[assets]` is not configured, `embed-upload.js` also needs to load from the same origin as `embed.js`.

## Privacy

Readers' browsers request images from the image domain. Cloudflare sees those requests. See [`privacy-policy.template.md`](privacy-policy.template.md) and [`compliance/data-inventory.md`](compliance/data-inventory.md).

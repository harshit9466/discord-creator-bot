const {
  EmbedBuilder, ContainerBuilder, SectionBuilder, TextDisplayBuilder, ThumbnailBuilder,
  MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, escapeMarkdown,
} = require('discord.js');
const { isImageUrl, stripCdnSignature } = require('./media');

// Shared "render a post as a Discord message" logic, used by both the Feed
// (feedCard.js) and the creator directory's Forum mirror (forumDirectory.js).
// Lives here rather than in feedCard.js specifically because forumDirectory.js
// already gets required BY feedCard.js (for syncForumPost/mirrorPost) — putting
// this in feedCard.js would make that a circular require.
//
// Two renderings, chosen by media count:
//  - 0 or 1 media item → the classic embed card (author avatar, colour bar, image).
//  - 2+ media items → a Components V2 card whose MediaGallery shows every photo AND
//    video in Discord's native grid, exactly like a multi-attachment message. Stacked
//    embeds can't do that: each embed image renders as its own full-width block.
const MAX_GALLERY_ITEMS = 10; // Discord's MediaGallery cap

function getCardColor(post) {
  return post.content_type === 'NSFW' ? 0xE0245E : 0x43B581;
}

function collectAllMedia(post) {
  return [post.media_url, ...(post.extraMediaUrls || [])].filter(Boolean);
}

function usesGallery(post) {
  return collectAllMedia(post).length > 1;
}

function footerText(post) {
  return `${post.content_type} · Requests ${post.requests_open ? 'Open' : 'Closed'}`;
}

function buildPostCard({ creatorTag, avatarUrl, post }) {
  const embed = new EmbedBuilder()
    .setAuthor({ name: creatorTag, iconURL: avatarUrl })
    .setColor(getCardColor(post))
    .setFooter({ text: footerText(post) });

  if (isImageUrl(post.media_url)) embed.setImage(post.media_url);
  if (post.caption) embed.setDescription(post.caption);
  return embed;
}

// Extra images become their own bare embeds (Discord caps a message at 10 embeds
// total, so main + up to 9 more). Only used for the legacy single-media path now
// and for editing Feed posts that were published before the gallery card existed.
// Videos can't be embedded at all, so collectVideoFiles below attaches them as raw
// files instead, which Discord renders as playable attachments alongside the embeds.
function buildGalleryEmbeds(post) {
  const extraImages = (post.extraMediaUrls || []).filter(isImageUrl).slice(0, 9);
  return extraImages.map((url) => new EmbedBuilder().setColor(getCardColor(post)).setImage(url));
}

function collectVideoFiles(post) {
  return collectAllMedia(post).filter((url) => !isImageUrl(url));
}

// `actionRows` (e.g. the Feed's Profile / Request buttons) go inside the container
// so they read as part of the card. The gallery references the stored URLs directly —
// no download/re-upload — so a refresh is just "rebuild from the DB row".
function buildGalleryContainer({ creatorTag, avatarUrl, post, actionRows = [], unsigned = false }) {
  // Unlike an embed author field, TextDisplay renders markdown — escape the name so
  // a display name like "*cool*" can't restyle the header.
  const headerText = new TextDisplayBuilder().setContent(
    post.caption ? `**${escapeMarkdown(creatorTag)}**\n${post.caption}` : `**${escapeMarkdown(creatorTag)}**`,
  );

  const container = new ContainerBuilder().setAccentColor(getCardColor(post));
  if (avatarUrl) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(headerText)
        .setThumbnailAccessory(new ThumbnailBuilder({ media: { url: avatarUrl } })),
    );
  } else {
    container.addTextDisplayComponents(headerText);
  }

  const items = collectAllMedia(post).slice(0, MAX_GALLERY_ITEMS)
    .map((url) => new MediaGalleryItemBuilder().setURL(unsigned ? stripCdnSignature(url) : url));
  container
    .addMediaGalleryComponents(new MediaGalleryBuilder().addItems(items))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${footerText(post)}`));

  if (actionRows.length > 0) container.addActionRowComponents(...actionRows);
  return container;
}

// A V2 message has no `content`/`embeds`, and TextDisplay mentions DO ping (embed
// descriptions never did) — creator captions are user input, so pings are always off.
function buildGalleryPayload(args) {
  return {
    components: [buildGalleryContainer(args)],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

// Full payload for channel.send(). `actionRows` is what the legacy path passes as
// top-level `components` and the gallery path tucks inside its container.
function buildPostMessage({ creatorTag, avatarUrl, post, actionRows = [] }) {
  if (usesGallery(post)) return buildGalleryPayload({ creatorTag, avatarUrl, post, actionRows });
  return {
    embeds: [buildPostCard({ creatorTag, avatarUrl, post }), ...buildGalleryEmbeds(post)],
    files: collectVideoFiles(post),
    components: actionRows,
  };
}

// Payload for message.edit(). The choice is driven by the EXISTING message, not the
// post's current media count: Discord never lets a message drop the V2 flag, so a
// gallery post that's been trimmed to one photo must stay a V2 card, and a post
// published before galleries existed must keep editing as embeds. A legacy edit
// leaves the message's files and buttons untouched, same as before.
function buildPostEdit(message, { creatorTag, avatarUrl, post, actionRows = [] }) {
  if (message.flags?.has(MessageFlags.IsComponentsV2)) {
    return buildGalleryPayload({ creatorTag, avatarUrl, post, actionRows });
  }
  return { embeds: [buildPostCard({ creatorTag, avatarUrl, post }), ...buildGalleryEmbeds(post)] };
}

// The Feed entry as a creator's own post would look: no card, just what a normal
// message shows — the caption, the media in Discord's native grid, a small status
// line and the action buttons. The creator's name and avatar come from the webhook
// that sends it (services/feedWebhook.js), so nothing here repeats them. Media URLs
// go in unsigned because this payload is rebuilt on every edit, long after the
// original signed links expired.
function buildCreatorPostPayload({ post, actionRows = [] }) {
  const components = [];
  if (post.caption) components.push(new TextDisplayBuilder().setContent(post.caption));

  const media = collectAllMedia(post).slice(0, MAX_GALLERY_ITEMS);
  if (media.length > 0) {
    components.push(new MediaGalleryBuilder().addItems(media.map((url) => new MediaGalleryItemBuilder().setURL(stripCdnSignature(url)))));
  }
  components.push(new TextDisplayBuilder().setContent(`-# ${footerText(post)}`), ...actionRows);

  return { components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

// One-off migration payload (scripts/convertLegacyPostsToGallery.js): turns an
// existing embed-style message into a gallery card in place. Discord rejects
// IS_COMPONENTS_V2 on an edit unless content and embeds are explicitly cleared.
// `attachments` is deliberately left out of the payload, but don't count on the
// bot's own re-uploaded video copies surviving: after the real conversion Discord
// listed none on the edited message. The gallery points at the creators' original
// uploads, and stored URLs are mostly expired by now, so it gets them unsigned and
// lets Discord re-sign them.
function buildGalleryConversion(args) {
  return { ...buildGalleryPayload({ ...args, unsigned: true }), content: null, embeds: [] };
}

module.exports = {
  getCardColor, buildPostCard, buildGalleryEmbeds, collectVideoFiles, usesGallery, buildPostMessage, buildPostEdit,
  buildGalleryConversion, buildCreatorPostPayload,
};

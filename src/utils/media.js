const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp)(\?|$)/i;

function isImageUrl(url) {
  if (!url) return false; // text-only posts have no media_url at all
  return IMAGE_EXTENSIONS.test(url);
}

// Discord signs attachment CDN URLs (?ex=&is=&hm=) and the signature expires after
// about a day. Their docs say to pass the URL without those params and Discord
// re-signs it itself, so re-rendering an old post must not re-submit a dead signature.
const CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const SIGNATURE_PARAMS = ['ex', 'is', 'hm'];

function stripCdnSignature(url) {
  try {
    const parsed = new URL(url);
    if (!CDN_HOSTS.has(parsed.hostname)) return url;
    SIGNATURE_PARAMS.forEach((param) => parsed.searchParams.delete(param));
    return parsed.toString();
  } catch {
    return url;
  }
}

module.exports = { isImageUrl, stripCdnSignature };

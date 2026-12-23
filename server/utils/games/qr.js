import bwipjs from 'bwip-js';

/*
  The QR code a friend scans to join a game: the game type's join page with the game's code in it, on this site.

  The origin comes from the request, since a phone needs the whole address and kempo does not know its own public name. It
  is read from the forwarded headers a proxy sends, so the code also works behind Caddy.
*/
export const joinLink = ({ origin, path, code }) => `${origin.replace(/\/+$/, '')}${path.replace('{code}', encodeURIComponent(code))}`;

export const originOf = (request) => {
  const protocol = String(request.headers?.['x-forwarded-proto'] || '').split(',')[0].trim() || (request.secure ? 'https' : 'http');
  const host = String(request.headers?.['x-forwarded-host'] || request.headers?.host || '').split(',')[0].trim();
  return `${protocol}://${host}`;
};

/* The link as an SVG that scales to any size. Drawn on the server, so no script or font is needed to show it. */
export const qrSvg = (text) => bwipjs.toSVG({
  bcid: 'qrcode',
  text,
  scale: 4,
  eclevel: 'M',
  backgroundcolor: 'FFFFFF',
});

const MAX_SNAPS = 10;
const MAX_SNAP_BYTES = 500 * 1024;
const MAX_LOGO_BYTES = 5 * 1024 * 1024;
const SNAP_ALLOWED_MIME = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];

module.exports = {
  MAX_SNAPS,
  MAX_SNAP_BYTES,
  MAX_LOGO_BYTES,
  SNAP_ALLOWED_MIME,
};
